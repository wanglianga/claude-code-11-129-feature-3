import { useLab } from '../state/labStore';
import { Project, SwitchConfig, TreeSnapshot } from '../sim/types';
import { computeTree } from '../sim/tree';
/**
 * 无环转发教学协议面板：并排展示
 *   ① 邻居通告 / 集中计算依据   ② 待采用树   ③ 当前数据树
 * 以及纪元、屏障、控制消息与暂停统计。所有数字都来自实际模拟运行态。
 */

function swName(p: Project, id: string | null | undefined): string {
  if (!id) return '—';
  const d = p.devices.find((x) => x.id === id);
  return d ? d.name : id;
}

function bridgeLabel(d: SwitchConfig): string {
  return `#${d.bridgeId} ${d.name}`;
}

/** 当前数据树（协议未启用时为空） */
function activeTreeOf(p: Project): TreeSnapshot | null {
  return p.coordinator.enabled ? p.coordinator.active : null;
}

/**
 * 分布方式的「待采用树」：在本地协调器收齐并核对前，用各交换机当前的稳定本地结果
 * 拼出一个候选视图，便于并排观察它与集中计算依据、当前数据树的差异。
 */
function localPendingTree(p: Project): TreeSnapshot | null {
  const c = p.coordinator;
  if (!c.enabled || c.mode !== 'distributed') return null;
  const roles: TreeSnapshot['roles'] = {};
  const edges: TreeSnapshot['edges'] = [];
  for (const d of p.devices) {
    if (d.kind !== 'switch') continue;
    const br = p.bridgeRuntime[d.id];
    if (!br) continue;
    const best = br.best.reduce<typeof br.best[number] | null>(
      (a, b) => (a === null || b.rootBridgeId < a.rootBridgeId ? b : a),
      null,
    );
    if (!best) continue;
    const parent = best.nextHopId && best.nextHopId !== d.id && best.nextHopPort !== null
      ? { parentId: best.nextHopId, port: best.nextHopPort }
      : null;
    roles[d.id] = {
      switchId: d.id,
      bridgeId: d.bridgeId,
      componentRoot: best.rootBridgeId,
      rootDistance: best.distance,
      parent,
    };
    if (parent) {
      const link = p.links.find(
        (l) =>
          (l.a.deviceId === d.id && l.a.port === parent.port) ||
          (l.b.deviceId === d.id && l.b.port === parent.port),
      );
      const isA = link?.a.deviceId === d.id;
      edges.push({
        childId: d.id,
        childPort: parent.port,
        parentId: parent.parentId,
        parentPort: link ? (isA ? link.b.port : link.a.port) : 0,
        cost: link?.cost ?? 0,
      });
    }
  }
  if (Object.keys(roles).length === 0) return null;
  return { epoch: c.epoch, computedAt: p.now, roles, edges };
}

function pendingTreeOf(p: Project): TreeSnapshot | null {
  const c = p.coordinator;
  if (!c.enabled) return null;
  if (c.mode === 'distributed') return c.proposed ?? localPendingTree(p);
  return c.proposed;
}

export function TreePanel() {
  const project = useLab((s) => s.project);
  const { setProtocol } = useLab.getState();
  const c = project.coordinator;
  const switches = project.devices.filter((d): d is SwitchConfig => d.kind === 'switch');

  // 集中计算依据：按当前拓扑整体计算的「定义树」（用于对照待采用树/数据树）
  const reference = computeTree(project.devices, project.links, c.epoch, project.now);
  const active = activeTreeOf(project);
  const pending = pendingTreeOf(project);

  // 邻居视图：每台交换机当前掌握的邻居（集中=上报依据；分布=当前最优根与距离）
  const neighborRows = switches.map((sw) => {
    const br = project.bridgeRuntime[sw.id];
    const neighbors = project.links
      .filter(
        (l) =>
          l.connected &&
          ((l.a.deviceId === sw.id && project.devices.find((d) => d.id === l.b.deviceId)?.kind === 'switch') ||
            (l.b.deviceId === sw.id && project.devices.find((d) => d.id === l.a.deviceId)?.kind === 'switch')),
      )
      .map((l) => {
        const isA = l.a.deviceId === sw.id;
        const peerId = isA ? l.b.deviceId : l.a.deviceId;
        const localPort = isA ? l.a.port : l.b.port;
        const peer = project.devices.find((d) => d.id === peerId) as SwitchConfig | undefined;
        return { peer, localPort, cost: l.cost };
      });
    return { sw, br, neighbors };
  });

  const adoptProgress = (() => {
    const parts = reference.edges.length > 0 ? Object.keys(reference.roles) : switches.map((s) => s.id);
    if (!c.enabled) return { done: 0, total: 0, label: '未启用' };
    // 已统一采用：显示整体 1/1，而不是残留的确认计数
    if (!c.paused && c.active) return { done: 1, total: 1, label: '已统一采用' };
    if (c.mode === 'central') return { done: c.acked.length, total: parts.length, label: '确认提案' };
    return { done: c.reported.length, total: parts.length, label: '上报稳定父边' };
  })();

  return (
    <div className="tree-panel">
      <div className="tree-head">
        <span className="panel-title" style={{ border: 'none', padding: 0 }}>
          无环转发教学协议（教学协议，非真实 STP）
        </span>
        <div className="tree-controls">
          <label className="tree-toggle">
            <input type="checkbox" checked={c.enabled} onChange={(e) => setProtocol({ enabled: e.target.checked })} />
            启用
          </label>
          <select
            className="select select-small"
            value={c.mode}
            disabled={!c.enabled}
            onChange={(e) => setProtocol({ mode: e.target.value as 'central' | 'distributed' })}
          >
            <option value="central">集中方式</option>
            <option value="distributed">分布方式</option>
          </select>
          <label className="tree-toggle">
            控制延迟
            <input
              className="input tree-delay"
              type="number"
              min={1}
              value={c.ctrlDelayMs}
              disabled={!c.enabled}
              onChange={(e) => setProtocol({ ctrlDelayMs: Number(e.target.value) })}
            />
            ms
          </label>
          <span className={`tag ${c.paused ? 'tag-bad' : 'tag-ok'}`}>
            {c.enabled ? (c.paused ? '屏障中·数据暂停' : '已统一采用·可转发') : '未启用'}
          </span>
        </div>
      </div>

      <div className="tree-meta">
        <span>纪元 <b className="mono">{c.epoch}</b></span>
        <span>{adoptProgress.label} <b className="mono">{adoptProgress.done}/{adoptProgress.total}</b></span>
        <span>控制消息 发 {c.ctrlSent} / 达 {c.ctrlDelivered}</span>
        <span>累计暂停 <b className="mono">{c.totalPauseMs}</b> ms</span>
        {c.discarded > 0 && <span className="warn-text">中途作废 {c.discarded} 次</span>}
        {c.mismatchRounds > 0 && <span className="warn-text">核对不一致 {c.mismatchRounds} 轮</span>}
      </div>

      <div className="tree-cols">
        <div className="tree-col">
          <div className="tree-col-title">
            {c.mode === 'central' ? '① 集中计算依据（各交换机邻居与链路成本）' : '① 邻居通告（本地最优根 / 距离）'}
          </div>
          <div className="tree-col-body">
            {neighborRows.map(({ sw, br, neighbors }) => (
              <div key={sw.id} className="tree-card">
                <div className="tree-card-head">
                  <b>{bridgeLabel(sw)}</b>
                  {br?.participating && (
                    <span className="tag">
                      本地根 {br.stableRoot || '—'} · 距离 {br.stableDistance}
                    </span>
                  )}
                </div>
                <div className="tree-neighbors">
                  {neighbors.length === 0 && <span className="empty">无交换机邻居</span>}
                  {neighbors.map((n, i) => (
                    <span key={i} className="nei-chip">
                      :{n.localPort} ⇄ {n.peer ? bridgeLabel(n.peer) : '?'} · 成本 {n.cost}
                    </span>
                  ))}
                </div>
                {c.mode === 'distributed' && br && br.best.length > 0 && (
                  <div className="tree-best">
                    {br.best.map((b) => (
                      <div key={b.rootBridgeId} className="mono">
                        根 {b.rootBridgeId} · 距离 {b.distance} · 下一跳{' '}
                        {b.nextHopId === sw.id ? '自身' : swName(project, b.nextHopId)} · 路径[{b.path.join('→')}]
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {switches.length === 0 && <div className="empty">工程中还没有交换机</div>}
          </div>
        </div>

        <div className="tree-col">
          <div className="tree-col-title">② 待采用树（尚未统一生效）</div>
          <div className="tree-col-body">
            {!c.enabled && <div className="empty">协议未启用</div>}
            {c.enabled && !pending && (
              <div className="empty">纪元 {c.epoch} 正在收集/收敛，尚无完整父边集合</div>
            )}
            {c.enabled && pending && (
              <TreeView project={project} tree={pending} tone="proposed" />
            )}
            {c.enabled && pending && (
              <div className="tree-note">
                {c.mode === 'distributed' && !c.proposed
                  ? '这是各交换机当前的本地稳定结果汇总（未统一采用）。本地协调器会收齐全部稳定结果并与目标树逐条核对，稳定前继续控制通告。'
                  : '采用条件：全部当前交换机确认同一完整父边集合后，协调屏障统一生效，不混用两棵树。'}
              </div>
            )}
          </div>
        </div>

        <div className="tree-col">
          <div className="tree-col-title">③ 当前数据树（正在承载用户数据）</div>
          <div className="tree-col-body">
            {!c.enabled && <div className="empty">未启用：普通学习型二层转发（无阻塞边）</div>}
            {c.enabled && !active && <div className="empty">尚无已统一采用的数据树（数据面暂停）</div>}
            {c.enabled && active && <TreeView project={project} tree={active} tone="active" />}
          </div>
        </div>
      </div>
    </div>
  );
}

function TreeView({ project, tree, tone }: { project: Project; tree: TreeSnapshot; tone: 'proposed' | 'active' }) {
  const roles = Object.values(tree.roles).sort((a, b) => a.bridgeId - b.bridgeId);
  return (
    <div className={`tree-view tree-view-${tone}`}>
      <div className="tree-sub">纪元 {tree.epoch} · 父边 {tree.edges.length} 条 · 计算于 t={tree.computedAt}ms</div>
      <table className="mini-table">
        <thead>
          <tr><th>交换机</th><th>分量根</th><th>角色</th></tr>
        </thead>
        <tbody>
          {roles.map((r) => {
            const sw = project.devices.find((d) => d.id === r.switchId) as SwitchConfig | undefined;
            return (
              <tr key={r.switchId}>
                <td>{sw ? bridgeLabel(sw) : r.switchId}</td>
                <td className="mono">{r.componentRoot}</td>
                <td>{r.parent ? `${swName(project, r.parent.parentId)}:${r.parent.port}，距离 ${r.rootDistance}` : '根'}</td>
              </tr>
            );
          })}
          {roles.length === 0 && <tr><td colSpan={3} className="empty">无交换机</td></tr>}
        </tbody>
      </table>
      <div className="tree-sub">树边：</div>
      <div className="tree-edges">
        {tree.edges.map((e) => (
          <span key={`${e.childId}-${e.childPort}`} className="edge-chip">
            {swName(project, e.childId)}:{e.childPort} → {swName(project, e.parentId)}:{e.parentPort}（成本 {e.cost}）
          </span>
        ))}
        {tree.edges.length === 0 && <span className="empty">无树边</span>}
      </div>
    </div>
  );
}

