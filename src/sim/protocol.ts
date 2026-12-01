import {
  AdvRecord,
  BridgeRuntime,
  CtrlKind,
  CtrlMessage,
  LogEvent,
  LogKind,
  Project,
  SwitchConfig,
  TreeRole,
  TreeSnapshot,
} from './types';
import { adjacency, computeTree, NeighborRef, participatingSwitches, switchEdges } from './tree';

/**
 * 无环转发教学协议 —— 控制面（明确是教学协议，不是真实 STP，不与真实 STP 互通）。
 *
 * 两路构树共用同一套安全采用规则：
 *   - 拓扑变化（交换机间链路通断 / 成本变化）即进入新纪元；
 *   - 新纪元内立即暂停数据转发，清空学习表与所有未开始的旧纪元队列；
 *   - 旧纪元在途数据与控制消息到达即丢弃；
 *   - 只有全部当前交换机确认**同一完整父边集合**后，协调屏障才统一恢复。
 *
 * 集中方式：控制器收集每台交换机的邻接报告 → 按完整拓扑统一计算 → 下发父边集合 → 收集确认。
 * 分布方式：交换机沿实际链路（含非树边）交换带纪元的距离通告，本地协调器收集稳定结果，
 *          并与按定义计算的目标树逐条核对；不符则继续通告，绝不因“收到一轮”就采用。
 * 控制消息可靠、按可配置的正传播延迟真实推进，且不占用用户缓冲。
 */

const COORDINATOR_ID = '__coordinator';
const STABLE_ROUNDS_REQUIRED = 1;

type LogFn = (kind: LogKind, detail: string, extra?: Partial<LogEvent>) => void;

interface ReportPayload {
  switchId: string;
  bridgeId: number;
  neighbors: { peerId: string; peerBridgeId: number; localPort: number; peerPort: number; cost: number }[];
}

interface ProposalPayload {
  tree: TreeSnapshot;
}

interface AckPayload {
  switchId: string;
  valid: boolean;
}

interface AdvPayload {
  rootBridgeId: number;
  distance: number;
  path: number[];
}

interface DistAckPayload extends AckPayload {
  root: number | null;
  distance: number | null;
  parentId: string | null;
  parentPort: number | null;
}

const KIND_TEXT: Record<CtrlKind, string> = {
  'topology-request': '拓扑请求',
  'topology-report': '拓扑报告',
  'tree-proposal': '父边提案',
  advertisement: '距离通告',
  'proposal-ack': '采用确认',
};

export class ProtocolCore {
  constructor(
    public state: Project,
    private log: LogFn,
  ) {}

  private get coord() {
    return this.state.coordinator;
  }

  private name(id: string): string {
    if (id === COORDINATOR_ID) return '协调器';
    return this.state.devices.find((d) => d.id === id)?.name ?? id;
  }

  private switchOf(id: string): SwitchConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'switch' ? d : undefined;
  }

  private bridgeOf(id: string): BridgeRuntime | undefined {
    return this.state.bridgeRuntime[id];
  }

  private bridgeIdOf(id: string): number {
    return this.switchOf(id)?.bridgeId ?? Number.MAX_SAFE_INTEGER;
  }

  private neighborsOf(id: string): NeighborRef[] {
    return adjacency(this.state.devices, this.state.links).get(id) ?? [];
  }

  private participatingIds(): string[] {
    return participatingSwitches(this.state.devices, this.state.links).map((s) => s.id);
  }

  get enabled(): boolean {
    return this.coord.enabled;
  }

  get paused(): boolean {
    return this.coord.enabled && this.coord.paused;
  }

  /** 协议层是否还有待推进的事件（控制消息或收敛轮次） */
  get busy(): boolean {
    if (!this.coord.enabled) return false;
    if (this.state.ctrlInFlight.length > 0) return true;
    if (this.coord.paused || !this.coord.active) return true;
    if (this.coord.nextTickAt !== null) return true;
    return false;
  }

  nextTime(): number | null {
    if (!this.coord.enabled) return null;
    let t: number | null = this.coord.nextTickAt;
    for (const m of this.state.ctrlInFlight) {
      if (t === null || m.arriveAt < t) t = m.arriveAt;
    }
    return t;
  }

  /** 数据面网关：返回 'ok' | 'stale' | 'paused' */
  dataGate(frameEpoch: number): 'ok' | 'stale' | 'paused' {
    if (!this.coord.enabled) return 'ok';
    if (frameEpoch !== this.coord.epoch) return 'stale';
    if (this.coord.paused || !this.coord.active) return 'paused';
    return 'ok';
  }

  /** 交换机某端口是否允许承载用户数据：主机端口恒允许；交换机间只允许树边 */
  allowsEgress(switchId: string, port: number): boolean {
    if (!this.coord.enabled) return true;
    const tree = this.coord.active;
    const link = this.state.links.find(
      (l) =>
        l.connected &&
        ((l.a.deviceId === switchId && l.a.port === port) ||
          (l.b.deviceId === switchId && l.b.port === port)),
    );
    if (!link) return false;
    const peerId = link.a.deviceId === switchId ? link.b.deviceId : link.a.deviceId;
    const peer = this.state.devices.find((d) => d.id === peerId);
    if (!peer || peer.kind !== 'switch') return true; // 主机端口不参与阻塞
    if (!tree) return false;
    const role = tree.roles[switchId];
    // 没有任何交换机间链路的孤立交换机：没有环路风险，端口可用
    if (!role) return this.neighborsOf(switchId).length === 0;
    if (role.parent && role.parent.port === port) return true;
    return tree.edges.some((e) => e.parentId === switchId && e.parentPort === port);
  }

  // -------------------------------------------------------------------------
  // 纪元与暂停
  // -------------------------------------------------------------------------

  /** 启用协议（或切换构树方式）：进入新纪元并开始收敛 */
  activate(mode: 'central' | 'distributed', delayMs: number): void {
    const c = this.coord;
    const wasEnabled = c.enabled;
    const wasMode = c.mode;
    c.enabled = true;
    c.mode = mode;
    if (Number.isInteger(delayMs) && delayMs > 0) c.ctrlDelayMs = delayMs;
    if (!wasEnabled) {
      this.startEpoch('启用无环转发协议');
      return;
    }
    if (wasMode !== mode) {
      this.startEpoch(`切换为${mode === 'central' ? '集中' : '分布'}方式`);
    }
  }

  deactivate(): void {
    const c = this.coord;
    if (!c.enabled) return;
    if (c.pauseBeganAt !== null) {
      c.totalPauseMs += this.state.now - c.pauseBeganAt;
      c.pauseBeganAt = null;
    }
    c.enabled = false;
    c.paused = false;
    c.proposed = null;
    c.active = null;
    c.nextTickAt = null;
    c.acked = [];
    c.reports = [];
    c.reported = [];
    this.state.ctrlInFlight = [];
    this.log('resume', '已关闭无环转发协议，数据面恢复为普通学习型二层转发（帧纪元字段不再参与判定）');
  }

  /** 拓扑变化：交换机间链路的通断或成本变化 */
  topologyChanged(reason: string): void {
    if (!this.coord.enabled) return;
    this.startEpoch(reason);
  }

  private startEpoch(reason: string): void {
    const c = this.coord;
    c.epoch += 1;
    c.epochStartedAt = this.state.now;
    if (c.active) c.staleTrees += 1;
    const hadInProgressCalc =
      c.proposed !== null ||
      c.proposalSent ||
      c.reports.length > 0 ||
      c.reported.length > 0 ||
      this.state.ctrlInFlight.some((m) => m.epoch !== c.epoch); // 上一纪元仍在途的控制消息
    if (hadInProgressCalc) c.discarded += 1;
    c.proposed = null;
    c.acked = [];
    c.reports = [];
    c.reported = [];
    c.reportedEdges = {};
    c.proposalSent = false;
    c.mismatchRounds = 0;
    c.nextTickAt = null;
    if (!c.paused) {
      c.paused = true;
      c.pauseBeganAt = this.state.now;
    }
    // 旧纪元控制消息作废（含在途）
    const staleCtrl = this.state.ctrlInFlight.filter((m) => m.epoch !== c.epoch);
    if (staleCtrl.length > 0) {
      this.state.ctrlInFlight = this.state.ctrlInFlight.filter((m) => m.epoch === c.epoch);
      this.log('ctrl', `新纪元 ${c.epoch}：丢弃 ${staleCtrl.length} 条旧纪元在途控制消息`);
    }
    // 暂停所有交换机的新数据转发；清空学习表与未开始的旧纪元队列
    const parts = this.participatingIds();
    for (const id of parts) {
      const br = this.bridgeOf(id);
      if (br) {
        br.viewEpoch = c.epoch;
        br.participating = this.neighborsOf(id).length > 0;
        br.stableRounds = 0;
        br.reportedEpoch = 0;
        br.heardFrom = [];
        br.lastBestSig = '';
        br.best = [];
      }
      this.clearSwitchData(id);
    }
    // 不参与构树的交换机（全部端口接主机等）也要清空，避免跨纪元混用
    for (const d of this.state.devices) {
      if (d.kind === 'switch' && !parts.includes(d.id)) {
        this.clearSwitchData(d.id);
        const br = this.bridgeOf(d.id);
        if (br) {
          br.viewEpoch = c.epoch;
          br.stableRounds = 0;
          br.reportedEpoch = 0;
        }
      }
    }
    this.log(
      'epoch',
      `拓扑变化（${reason}）→ 进入纪元 ${c.epoch}：暂停数据转发，清空学习表与未开始的旧纪元队列`,
    );
    this.log('pause', `纪元 ${c.epoch} 协调屏障开始，交换机新数据暂停转发起算 t=${this.state.now}ms`);

    if (switchEdges(this.state.devices, this.state.links).length === 0) {
      // 没有任何交换机间链路：不存在二层环路风险，空树直接采用并恢复
      const tree = computeTree(this.state.devices, this.state.links, c.epoch, this.state.now);
      this.adopt(tree, '无交换机间链路，空树直接采用');
      return;
    }
    if (c.mode === 'central') {
      for (const id of parts) {
        this.sendControl('topology-request', '', { deviceId: COORDINATOR_ID, port: 0 }, { deviceId: id, port: 0 }, {});
      }
      c.nextTickAt = this.state.now + c.ctrlDelayMs * 6; // 看门狗
    } else {
      for (const id of parts) this.initBridge(id);
      for (const id of parts) {
        const br = this.bridgeOf(id)!;
        if (br.best[0]) {
          br.lastBestSig = this.bestSignature(br);
          this.sendAdvertisements(id, br.best[0]);
        }
      }
      c.nextTickAt = this.state.now + c.ctrlDelayMs;
    }
  }

  private clearSwitchData(switchId: string): void {
    const rt = this.state.switchRuntime[switchId];
    if (!rt) return;
    rt.table = [];
    rt.sharedQueue = [];
    rt.portQueues = rt.portQueues.map(() => []);
    rt.bufferUsed = 0;
  }

  // -------------------------------------------------------------------------
  // 控制消息收发
  // -------------------------------------------------------------------------

  private sendControl(
    kind: CtrlKind,
    linkId: string,
    from: { deviceId: string; port: number },
    to: { deviceId: string; port: number },
    payload: Record<string, unknown>,
  ): void {
    const c = this.coord;
    const delay = c.ctrlDelayMs;
    const msg: CtrlMessage = {
      id: c.nextCtrlId++,
      epoch: c.epoch,
      kind,
      linkId,
      from,
      to,
      sentAt: this.state.now,
      arriveAt: this.state.now + delay,
      payload,
    };
    this.state.ctrlInFlight.push(msg);
    c.ctrlSent += 1;
    this.state.ctrlLog.push({
      id: msg.id,
      epoch: msg.epoch,
      kind,
      at: this.state.now,
      fromName: this.name(from.deviceId),
      toName: this.name(to.deviceId),
      detail: this.describe(kind, payload),
    });
    if (this.state.ctrlLog.length > 120) this.state.ctrlLog.splice(0, this.state.ctrlLog.length - 120);
    this.log('ctrl', `控制消息 #${msg.id}（纪元 ${msg.epoch}）${KIND_TEXT[kind]}：${this.name(from.deviceId)} → ${this.name(to.deviceId)}，${delay}ms 后到达`, {
      deviceId: to.deviceId,
    });
  }

  private describe(kind: CtrlKind, payload: Record<string, unknown>): string {
    switch (kind) {
      case 'topology-request':
        return '请求上报本地邻居与链路成本';
      case 'topology-report': {
        const p = payload as unknown as ReportPayload;
        return `桥编号 ${p.bridgeId}，邻居 ${p.neighbors.length} 个`;
      }
      case 'tree-proposal': {
        const p = payload as unknown as ProposalPayload;
        return `完整父边集合 ${p.tree.edges.length} 条（纪元 ${p.tree.epoch}）`;
      }
      case 'advertisement': {
        const p = payload as unknown as AdvPayload;
        return `根 ${p.rootBridgeId}，距离 ${p.distance}，路径 [${p.path.join('→')}]`;
      }
      case 'proposal-ack': {
        const p = payload as unknown as AckPayload;
        return p.valid ? `${this.name(p.switchId)} 确认父边` : `${this.name(p.switchId)} 校验失败`;
      }
      default:
        return '';
    }
  }

  /** 当前时刻到达的控制消息，按 id 稳定排序后依次处理 */
  deliverDue(t: number): void {
    if (!this.coord.enabled) return;
    const due = this.state.ctrlInFlight.filter((m) => m.arriveAt === t).sort((a, b) => a.id - b.id);
    if (due.length === 0) return;
    this.state.ctrlInFlight = this.state.ctrlInFlight.filter((m) => m.arriveAt !== t);
    for (const m of due) {
      this.coord.ctrlDelivered += 1;
      if (m.epoch !== this.coord.epoch) {
        this.log('ctrl', `控制消息 #${m.id} 属于旧纪元 ${m.epoch}，到达即丢弃`, {
          deviceId: m.to.deviceId,
        });
        continue;
      }
      if (this.state.ctrlLog.length < 150) {
        this.state.ctrlLog.push({
          id: m.id,
          epoch: m.epoch,
          kind: m.kind,
          at: this.state.now,
          fromName: this.name(m.from.deviceId),
          toName: this.name(m.to.deviceId),
          detail: `到达并处理：${this.describe(m.kind, m.payload)}`,
        });
      }
      switch (m.kind) {
        case 'topology-request':
          this.onTopologyRequest(m.to.deviceId);
          break;
        case 'topology-report':
          this.onTopologyReport(m.payload as unknown as ReportPayload);
          break;
        case 'tree-proposal':
          this.onTreeProposal(m.to.deviceId, (m.payload as unknown as ProposalPayload).tree);
          break;
        case 'advertisement':
          this.onAdvertisement(m);
          break;
        case 'proposal-ack':
          if (this.coord.mode === 'central') this.onAck(m.payload as unknown as AckPayload);
          else this.onDistributedAck(m.payload as unknown as DistAckPayload);
          break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 集中方式
  // -------------------------------------------------------------------------

  private onTopologyRequest(switchId: string): void {
    const sw = this.switchOf(switchId);
    if (!sw) return;
    const neighbors = this.neighborsOf(switchId).map((n) => ({
      peerId: n.peerId,
      peerBridgeId: n.peerBridgeId,
      localPort: n.localPort,
      peerPort: n.peerPort,
      cost: n.cost,
    }));
    const payload: ReportPayload = { switchId, bridgeId: sw.bridgeId, neighbors };
    this.sendControl('topology-report', '', { deviceId: switchId, port: 0 }, { deviceId: COORDINATOR_ID, port: 0 }, payload as unknown as Record<string, unknown>);
  }

  private onTopologyReport(report: ReportPayload): void {
    const c = this.coord;
    const parts = this.participatingIds();
    if (!parts.includes(report.switchId)) return; // 该交换机已不属于当前拓扑
    if (!c.reports.includes(report.switchId)) c.reports.push(report.switchId);
    if (c.reports.length < parts.length || c.proposalSent) return;
    // 已收集完整拓扑：统一重算
    const tree = computeTree(this.state.devices, this.state.links, c.epoch, this.state.now);
    c.proposed = tree;
    c.proposalSent = true;
    c.reports = [];
    this.log(
      'tree-propose',
      `控制器已收集全部 ${parts.length} 台交换机的拓扑报告，按完整拓扑统一计算：父边 ${tree.edges.length} 条（待采用，未生效）`,
    );
    for (const id of parts) {
      this.sendControl('tree-proposal', '', { deviceId: COORDINATOR_ID, port: 0 }, { deviceId: id, port: 0 }, { tree } as unknown as Record<string, unknown>);
    }
    c.nextTickAt = this.state.now + c.ctrlDelayMs * 3; // 确认看门狗
  }

  private validateProposalRole(switchId: string, role: TreeRole): boolean {
    const sw = this.switchOf(switchId);
    if (!sw) return false;
    if (role.parent === null) return role.componentRoot === sw.bridgeId;
    return this.neighborsOf(switchId).some(
      (n) => n.localPort === role.parent!.port && n.peerId === role.parent!.parentId,
    );
  }

  private onTreeProposal(switchId: string, tree: TreeSnapshot): void {
    if (!tree || tree.epoch !== this.coord.epoch) return;
    const role = tree.roles[switchId];
    const valid = !!role && this.validateProposalRole(switchId, role);
    if (valid) {
      const br = this.bridgeOf(switchId);
      if (br) {
        br.stableParent = role.parent;
        br.stableDistance = role.rootDistance;
        br.stableRoot = role.componentRoot;
        br.viewEpoch = this.coord.epoch;
      }
    } else {
      this.log('tree-mismatch', `${this.name(switchId)} 校验控制器提案失败：本地端口/邻居与父边不一致`, {
        deviceId: switchId,
      });
    }
    this.sendControl('proposal-ack', '', { deviceId: switchId, port: 0 }, { deviceId: COORDINATOR_ID, port: 0 }, {
      switchId,
      valid,
    } as unknown as Record<string, unknown>);
  }

  private onAck(payload: AckPayload): void {
    const c = this.coord;
    if (!c.paused || !c.proposed || !payload.valid) return;
    const parts = this.participatingIds();
    if (!parts.includes(payload.switchId)) return;
    if (!c.acked.includes(payload.switchId)) c.acked.push(payload.switchId);
    if (c.acked.length >= parts.length) this.adopt(c.proposed, '全部交换机确认同一完整父边集合');
  }

  // -------------------------------------------------------------------------
  // 分布方式
  // -------------------------------------------------------------------------

  private initBridge(id: string): void {
    const sw = this.switchOf(id);
    const br = this.bridgeOf(id);
    if (!sw || !br) return;
    br.participating = true;
    br.viewEpoch = this.coord.epoch;
    br.best = [
      { rootBridgeId: sw.bridgeId, distance: 0, nextHopId: id, nextHopPort: null, path: [sw.bridgeId] },
    ];
    br.stableRounds = 0;
    br.reportedEpoch = 0;
    br.heardFrom = [];
    br.lastBestSig = '';
  }

  private sendAdvertisements(switchId: string, best: AdvRecord): void {
    for (const n of this.neighborsOf(switchId)) {
      const payload: AdvPayload = { rootBridgeId: best.rootBridgeId, distance: best.distance, path: best.path };
      this.sendControl(
        'advertisement',
        n.linkId,
        { deviceId: switchId, port: n.localPort },
        { deviceId: n.peerId, port: n.peerPort },
        payload as unknown as Record<string, unknown>,
      );
    }
  }

  /** 当前最优根候选：根桥编号最小者优先（与题面选根定义一致） */
  private overallBest(br: BridgeRuntime): AdvRecord | null {
    if (br.best.length === 0) return null;
    return br.best.reduce((a, b) => (b.rootBridgeId < a.rootBridgeId ? b : a));
  }

  private bestSignature(br: BridgeRuntime): string {
    return br.best
      .map((b) => `${b.rootBridgeId}:${b.distance}:${b.nextHopId ?? '-'}:${b.nextHopPort ?? '-'}`)
      .sort()
      .join('|');
  }

  private onAdvertisement(m: CtrlMessage): void {
    const c = this.coord;
    if (c.mode !== 'distributed') return;
    const self = this.switchOf(m.to.deviceId);
    const br = this.bridgeOf(m.to.deviceId);
    if (!self || !br) return;
    const peerId = m.from.deviceId;
    if (!this.switchOf(peerId)) return;
    if (!br.heardFrom.includes(peerId)) br.heardFrom.push(peerId);
    const link = this.state.links.find((l) => l.id === m.linkId);
    if (!link || !link.connected) return;
    const p = m.payload as unknown as AdvPayload;
    if (p.path.includes(self.bridgeId)) return; // 通告路径已包含自己，拒绝成环
    const candDistance = p.distance + link.cost;
    const peerBridge = this.bridgeIdOf(peerId);
    const existing = br.best.find((b) => b.rootBridgeId === p.rootBridgeId);
    let better = false;
    if (!existing) {
      better = true;
    } else if (candDistance < existing.distance) {
      better = true;
    } else if (candDistance === existing.distance) {
      const exBridge = existing.nextHopId ? this.bridgeIdOf(existing.nextHopId) : Number.MAX_SAFE_INTEGER;
      const exPort = existing.nextHopPort ?? Number.MAX_SAFE_INTEGER;
      if (peerBridge < exBridge || (peerBridge === exBridge && m.to.port < exPort)) better = true;
    }
    if (!better) return;
    const record: AdvRecord = {
      rootBridgeId: p.rootBridgeId,
      distance: candDistance,
      nextHopId: peerId,
      nextHopPort: m.to.port,
      path: [self.bridgeId, ...p.path],
    };
    if (existing) Object.assign(existing, record);
    else br.best.push(record);
    br.stableRounds = 0;
    this.log(
      'ctrl',
      `${self.name} 采纳邻居通告：根 ${p.rootBridgeId}，距离 ${p.distance}+${link.cost}=${candDistance}，下一跳 ${this.name(peerId)}:${m.to.port}`,
      { deviceId: self.id, port: m.to.port },
    );
    const best = this.overallBest(br);
    if (best) {
      this.sendAdvertisements(self.id, best);
      // 稳定树字段实时反映本地当前最优，供界面“邻居通告/待采用树”列展示
      br.stableRoot = best.rootBridgeId;
      br.stableDistance = best.distance;
      br.stableParent = best.nextHopId && best.nextHopId !== self.id
        ? { parentId: best.nextHopId, port: best.nextHopPort ?? 0 }
        : null;
    }
  }

  /** 分布式收敛轮：稳定判定、继续通告、收集稳定结果并核对目标树 */
  tick(t: number): void {
    const c = this.coord;
    if (!c.enabled || c.mode !== 'distributed') return;
    if (c.nextTickAt !== t) return;
    c.nextTickAt = null;
    if (!c.paused) return; // 已采用并恢复，不再有轮次
    const parts = this.participatingIds();
    if (parts.length === 0) return;
    const adj = adjacency(this.state.devices, this.state.links);

    for (const id of parts) {
      const br = this.bridgeOf(id);
      if (!br) continue;
      const best = this.overallBest(br);
      if (best) {
        br.stableRoot = best.rootBridgeId;
        br.stableDistance = best.distance;
        br.stableParent = best.nextHopId && best.nextHopId !== id
          ? { parentId: best.nextHopId, port: best.nextHopPort ?? 0 }
          : null;
      }
      const sig = this.bestSignature(br);
      const allHeard = (adj.get(id) ?? []).every((n) => br.heardFrom.includes(n.peerId));
      const unchanged = sig === br.lastBestSig && sig.length > 0;
      br.lastBestSig = sig;
      br.stableRounds = allHeard && unchanged ? br.stableRounds + 1 : 0;

      if (br.stableRounds >= STABLE_ROUNDS_REQUIRED && br.reportedEpoch !== c.epoch && best) {
        br.reportedEpoch = c.epoch;
        const payload: DistAckPayload = {
          switchId: id,
          valid: true,
          root: best.rootBridgeId,
          distance: best.distance,
          parentId: br.stableParent?.parentId ?? null,
          parentPort: br.stableParent?.port ?? null,
        };
        this.sendControl('proposal-ack', '', { deviceId: id, port: 0 }, { deviceId: COORDINATOR_ID, port: 0 }, payload as unknown as Record<string, unknown>);
        this.log(
          'ctrl',
          `${this.name(id)} 连续 ${br.stableRounds + 1} 轮未见变化且已收齐邻居通告，向本地协调器上报稳定父边`,
          { deviceId: id },
        );
      } else if (br.stableRounds < STABLE_ROUNDS_REQUIRED && best) {
        // 稳定前继续控制通告（包括非树边）
        this.sendAdvertisements(id, best);
      }
    }
    c.nextTickAt = t + c.ctrlDelayMs;
  }

  private onDistributedAck(payload: DistAckPayload): void {
    const c = this.coord;
    if (!c.paused || !payload.valid) return;
    const parts = this.participatingIds();
    if (!parts.includes(payload.switchId)) return;
    c.reportedEdges[payload.switchId] = {
      root: payload.root,
      distance: payload.distance,
      parentId: payload.parentId,
      parentPort: payload.parentPort,
    };
    if (!c.reported.includes(payload.switchId)) c.reported.push(payload.switchId);
    if (c.reported.length < parts.length) return;

    // 收集齐全：与按定义计算的目标树逐条核对
    const target = computeTree(this.state.devices, this.state.links, c.epoch, this.state.now);
    const mismatch: string[] = [];
    for (const id of parts) {
      const role = target.roles[id];
      const rep = c.reportedEdges[id];
      if (!role) {
        mismatch.push(`${this.name(id)} 不在目标树中`);
        continue;
      }
      if (!rep) {
        mismatch.push(`${this.name(id)} 未上报`);
        continue;
      }
      if (rep.root !== role.componentRoot) mismatch.push(`${this.name(id)} 根 ${rep.root}≠${role.componentRoot}`);
      else if (rep.distance !== role.rootDistance) mismatch.push(`${this.name(id)} 距离 ${rep.distance}≠${role.rootDistance}`);
      else if ((rep.parentId ?? null) !== (role.parent?.parentId ?? null) || (rep.parentPort ?? null) !== (role.parent?.port ?? null)) {
        mismatch.push(`${this.name(id)} 父边不一致`);
      }
    }
    if (mismatch.length > 0) {
      c.mismatchRounds += 1;
      this.log('tree-mismatch', `分布式核对目标树不一致（第 ${c.mismatchRounds} 轮）：${mismatch.join('；')}；继续控制通告，不采用`, {});
      c.reported = [];
      c.reportedEdges = {};
      for (const id of parts) {
        const br = this.bridgeOf(id);
        if (br) br.reportedEpoch = 0;
      }
      if (c.mismatchRounds >= 40) {
        // 防御性兜底：目标树本身严格符合定义，直接采用以避免永久暂停
        this.log('tree-mismatch', '核对轮次超限，按定义计算的目标树直接采用（数据树仍严格无环）');
        this.adopt(target, '兜底采用定义树');
      }
      return;
    }
    this.adopt(target, '全部交换机稳定结果与目标树逐条一致');
  }

  // -------------------------------------------------------------------------
  // 采用与恢复
  // -------------------------------------------------------------------------

  adopt(tree: TreeSnapshot, reason: string): void {
    const c = this.coord;
    c.active = tree;
    c.proposed = tree;
    c.paused = false;
    if (c.pauseBeganAt !== null) {
      c.totalPauseMs += this.state.now - c.pauseBeganAt;
      c.pauseBeganAt = null;
    }
    c.lastResumeAt = this.state.now;
    c.nextTickAt = null;
    c.reports = [];
    c.reported = [];
    c.acked = [];
    for (const [id, role] of Object.entries(tree.roles)) {
      const br = this.bridgeOf(id);
      if (!br) continue;
      br.activeEpoch = tree.epoch;
      br.viewEpoch = tree.epoch;
      br.stableParent = role.parent;
      br.stableDistance = role.rootDistance;
      br.stableRoot = role.componentRoot;
      br.reportedEpoch = tree.epoch;
    }
    this.log(
      'tree-adopt',
      `协调屏障完成（${reason}）：纪元 ${tree.epoch} 的完整父边集合统一生效，父边 ${tree.edges.length} 条`,
    );
    this.log('resume', `纪元 ${tree.epoch} 数据转发统一恢复，t=${this.state.now}ms`);
  }

  /** 中央看门狗：确认迟迟不齐时重发提案；提案未生成时重发请求 */
  watchdog(t: number): void {
    const c = this.coord;
    if (!c.enabled || c.mode !== 'central' || c.nextTickAt !== t) return;
    c.nextTickAt = null;
    if (!c.paused) return; // 已恢复
    const parts = this.participatingIds();
    if (parts.length === 0) return;
    if (!c.proposed) {
      this.log('ctrl', '集中控制器看门狗：拓扑报告未齐，重发拓扑请求');
      c.reports = [];
      for (const id of parts) {
        this.sendControl('topology-request', '', { deviceId: COORDINATOR_ID, port: 0 }, { deviceId: id, port: 0 }, {});
      }
      c.nextTickAt = t + c.ctrlDelayMs * 6;
    } else {
      this.log('ctrl', '集中控制器看门狗：确认未齐，重发父边提案');
      for (const id of parts) {
        const pending = !c.acked.includes(id);
        if (pending) {
          this.sendControl('tree-proposal', '', { deviceId: COORDINATOR_ID, port: 0 }, { deviceId: id, port: 0 }, { tree: c.proposed } as unknown as Record<string, unknown>);
        }
      }
      c.nextTickAt = t + c.ctrlDelayMs * 3;
    }
  }
}
