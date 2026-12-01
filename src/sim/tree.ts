import { DeviceConfig, LinkConfig, ParentEdge, SwitchConfig, TreeEdge, TreeRole, TreeSnapshot } from './types';

/**
 * 无环转发教学协议 —— 纯计算核心（无 DOM、无时钟）。
 *
 * 明确声明：这是教学协议，不是真实 STP/RSTP，也不与真实 STP 报文互通。
 * 树定义（与题面一致）：
 *   1. 以「交换机—交换机」且已接通的链路为边，链路成本为正整数；
 *   2. 每个连通分量选**编号最小**的交换机为根；
 *   3. 其余交换机选择到根**总代价最小**的链路作为父边；
 *   4. 总代价相同则比邻居编号，再比本端端口编号；
 *   5. 每条树上链路恰有一端是父端（子端），父边集合即树边集合；
 *   6. 只有树边承载用户数据，非树边仍可承载控制消息。
 */

export interface SwitchTopoEdge {
  linkId: string;
  aId: string;
  aPort: number;
  bId: string;
  bPort: number;
  cost: number;
}

/**
 * 参与构树的全部交换机（按桥编号升序）。
 * 没有交换机间链路的孤立交换机也属于树的一员：它是一个只含自己的分量，根即自身。
 * 是否真的需要控制面收敛，由调用方按「是否存在交换机间链路」判断。
 */
export function participatingSwitches(devices: DeviceConfig[], _links: LinkConfig[]): SwitchConfig[] {
  return devices.filter((d): d is SwitchConfig => d.kind === 'switch').sort((x, y) => x.bridgeId - y.bridgeId);
}

/** 所有已接通的交换机间链路（按 (桥编号, 端口) 稳定排序，保证结果确定性） */
export function switchEdges(devices: DeviceConfig[], links: LinkConfig[]): SwitchTopoEdge[] {
  const sw = new Map<string, SwitchConfig>();
  for (const d of devices) if (d.kind === 'switch') sw.set(d.id, d);
  const out: SwitchTopoEdge[] = [];
  for (const l of links) {
    if (!l.connected || !Number.isInteger(l.cost) || l.cost <= 0) continue;
    const da = sw.get(l.a.deviceId);
    const db = sw.get(l.b.deviceId);
    if (!da || !db) continue;
    // 统一按 (桥编号) 定向 a→b，便于对称与去重
    const flip = da.bridgeId > db.bridgeId;
    out.push({
      linkId: l.id,
      aId: flip ? db.id : da.id,
      aPort: flip ? l.b.port : l.a.port,
      bId: flip ? da.id : db.id,
      bPort: flip ? l.a.port : l.b.port,
      cost: l.cost,
    });
  }
  out.sort((x, y) => {
    const bx = sw.get(x.aId)!.bridgeId - sw.get(y.aId)!.bridgeId;
    if (bx !== 0) return bx;
    if (x.aPort !== y.aPort) return x.aPort - y.aPort;
    const by = sw.get(x.bId)!.bridgeId - sw.get(y.bId)!.bridgeId;
    if (by !== 0) return by;
    return x.bPort - y.bPort;
  });
  return out;
}

/** 无向邻接（a、b 两端各自视角） */
export interface NeighborRef {
  linkId: string;
  /** 对端交换机 id */
  peerId: string;
  /** 对端桥编号 */
  peerBridgeId: number;
  /** 本端端口 */
  localPort: number;
  /** 对端端口 */
  peerPort: number;
  cost: number;
}

/** 交换机 id → 邻居列表（稳定排序：桥编号 → 本端端口） */
export function adjacency(devices: DeviceConfig[], links: LinkConfig[]): Map<string, NeighborRef[]> {
  const sw = new Map<string, SwitchConfig>();
  for (const d of devices) if (d.kind === 'switch') sw.set(d.id, d);
  const adj = new Map<string, NeighborRef[]>();
  const push = (from: string, ref: NeighborRef) => {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from)!.push(ref);
  };
  for (const e of switchEdges(devices, links)) {
    push(e.aId, {
      linkId: e.linkId,
      peerId: e.bId,
      peerBridgeId: sw.get(e.bId)!.bridgeId,
      localPort: e.aPort,
      peerPort: e.bPort,
      cost: e.cost,
    });
    push(e.bId, {
      linkId: e.linkId,
      peerId: e.aId,
      peerBridgeId: sw.get(e.aId)!.bridgeId,
      localPort: e.bPort,
      peerPort: e.aPort,
      cost: e.cost,
    });
  }
  for (const list of adj.values()) {
    list.sort((x, y) => x.peerBridgeId - y.peerBridgeId || x.localPort - y.localPort);
  }
  return adj;
}

/**
 * 按定义计算整张拓扑的父边集合。
 * 每个连通分量独立 Dijkstra；松弛时用 (邻居编号, 本端端口) 作为平局顺序，
 * 保证结果与题面定义完全一致。
 */
export function computeTree(
  devices: DeviceConfig[],
  links: LinkConfig[],
  epoch: number,
  computedAt: number,
): TreeSnapshot {
  const switches = participatingSwitches(devices, links);
  const adj = adjacency(devices, links);
  const roles: Record<string, TreeRole> = {};
  const edges: TreeEdge[] = [];

  // 分量划分（按桥编号升序遍历，未访问者开一个新分量）
  const visited = new Set<string>();
  for (const start of switches) {
    if (visited.has(start.id)) continue;
    // BFS 找分量
    const component: string[] = [];
    const stack = [start.id];
    visited.add(start.id);
    // 孤立交换机不参与 BFS 的边
    while (stack.length) {
      const cur = stack.pop()!;
      component.push(cur);
      for (const n of adj.get(cur) ?? []) {
        if (!visited.has(n.peerId)) {
          visited.add(n.peerId);
          stack.push(n.peerId);
        }
      }
    }
    const byBridge = new Map<string, SwitchConfig>();
    for (const d of devices) if (d.kind === 'switch') byBridge.set(d.id, d);
    const rootId = component.reduce((best, id) =>
      byBridge.get(id)!.bridgeId < byBridge.get(best)!.bridgeId ? id : best,
    );
    const rootBridge = byBridge.get(rootId)!.bridgeId;

    // Dijkstra（代价为正整数）
    const dist = new Map<string, number>();
    const parent = new Map<string, ParentEdge & { viaBridge: number; cost: number; parentPort: number }>();
    const done = new Set<string>();
    for (const id of component) dist.set(id, Number.POSITIVE_INFINITY);
    dist.set(rootId, 0);
    while (done.size < component.length) {
      // 选未完成中距离最小者；平局按桥编号
      let cur: string | null = null;
      for (const id of component) {
        if (done.has(id)) continue;
        if (cur === null) {
          cur = id;
          continue;
        }
        const dCur = dist.get(cur)!;
        const dId = dist.get(id)!;
        if (dId < dCur || (dId === dCur && byBridge.get(id)!.bridgeId < byBridge.get(cur)!.bridgeId)) {
          cur = id;
        }
      }
      if (cur === null || dist.get(cur) === Number.POSITIVE_INFINITY) break;
      done.add(cur);
      for (const n of adj.get(cur) ?? []) {
        if (done.has(n.peerId)) continue;
        const cand = dist.get(cur)! + n.cost;
        const old = dist.get(n.peerId)!;
        // 子端父边记录的是「本端端口」= 从子交换机视角的端口，即 n.peerPort
        if (cand < old) {
          dist.set(n.peerId, cand);
          parent.set(n.peerId, {
            parentId: cur,
            port: n.peerPort,
            viaBridge: byBridge.get(cur)!.bridgeId,
            cost: n.cost,
            parentPort: n.localPort,
          });
        } else if (cand === old) {
          // 平局：先比邻居编号（父端），再比本端端口编号
          const prev = parent.get(n.peerId)!;
          const curBridge = byBridge.get(cur)!.bridgeId;
          if (curBridge < prev.viaBridge || (curBridge === prev.viaBridge && n.peerPort < prev.port)) {
            parent.set(n.peerId, { parentId: cur, port: n.peerPort, viaBridge: curBridge, cost: n.cost, parentPort: n.localPort });
          }
        }
      }
    }

    for (const id of component) {
      const pe = parent.get(id);
      const d = dist.get(id)!;
      roles[id] = {
        switchId: id,
        bridgeId: byBridge.get(id)!.bridgeId,
        componentRoot: rootBridge,
        rootDistance: Number.isFinite(d) ? d : Number.POSITIVE_INFINITY,
        parent: pe ? { parentId: pe.parentId, port: pe.port } : null,
      };
      if (pe) {
        edges.push({ childId: id, childPort: pe.port, parentId: pe.parentId, parentPort: pe.parentPort, cost: pe.cost });
      }
    }
  }

  edges.sort((x, y) => {
    const bx = roles[x.childId]?.bridgeId ?? 0;
    const by = roles[y.childId]?.bridgeId ?? 0;
    return bx - by || x.childPort - y.childPort;
  });

  return { epoch, computedAt, roles, edges };
}

/** 严格比较两棵树的父边集合是否一致（屏障核对与测试用） */
export function sameTree(a: TreeSnapshot | null, b: TreeSnapshot | null): boolean {
  if (!a || !b) return a === b;
  const key = (t: TreeSnapshot) =>
    Object.values(t.roles)
      .map((r) => `${r.bridgeId}:${r.parent ? `${r.parent.parentId}@${r.parent.port}` : 'root'}`)
      .sort()
      .join('|');
  return key(a) === key(b);
}

/**
 * 给定树的父边集合，判断某个端口方向是否是树边（父边）。
 * 数据面只允许从「父边」或「子边」方向进出；其余端口（非树边）一律阻塞。
 */
export function isTreePort(tree: TreeSnapshot | null, switchId: string, port: number): boolean {
  if (!tree) return false;
  const self = tree.roles[switchId];
  if (!self) return false;
  if (self.parent && self.parent.port === port) return true; // 上游父边
  return tree.edges.some((e) => e.parentId === switchId && e.parentPort === port); // 下游子边
}
