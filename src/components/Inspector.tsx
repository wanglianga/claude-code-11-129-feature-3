import { useLab } from '../state/labStore';
import { HostConfig, LinkConfig, SwitchConfig } from '../sim/types';
import { serializationMs } from '../sim/validation';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

function HostInspector({ host }: { host: HostConfig }) {
  const { updateHost, sendFrame } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.hostRuntime[host.id];
  return (
    <div className="inspector-body">
      <Field label="主机名">
        <input className="input" defaultValue={host.name} onBlur={(e) => updateHost(host.id, { name: e.target.value })} />
      </Field>
      <Field label="48 位 MAC（唯一）">
        <input
          className="input mono"
          defaultValue={host.mac}
          onBlur={(e) => updateHost(host.id, { mac: e.target.value })}
        />
      </Field>
      <div className="hint">主机只有一块网卡（端口 0），连发帧按 FIFO 依次序列化。</div>
      <SendForm hostId={host.id} mac={host.mac} onSend={sendFrame} />
      <div className="section-title">本机接收档案（{rt?.received.length ?? 0}）</div>
      <div className="recv-list">
        {(rt?.received ?? []).slice(-8).reverse().map((r, i) => (
          <div key={i} className="recv-item">
            <span className="mono">t={r.at}ms</span>
            <span>帧 #{r.frame.frameNo} {r.frame.src}→{r.frame.dst}</span>
            <span>{r.frame.payloadBytes}B · 预算 {r.frame.budget}</span>
          </div>
        ))}
        {(!rt || rt.received.length === 0) && <div className="empty">尚未完整收到任何帧</div>}
      </div>
    </div>
  );
}

function SendForm({
  hostId,
  mac,
  onSend,
}: {
  hostId: string;
  mac: string;
  onSend: (hostId: string, dst: string, payloadBytes: number, budget: number) => unknown;
}) {
  const project = useLab((s) => s.project);
  const others = project.devices.filter((d) => d.kind === 'host' && d.id !== hostId) as HostConfig[];
  return (
    <form
      className="send-form"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const dst = String(fd.get('dst') || '');
        const payloadBytes = Number(fd.get('bytes'));
        const budget = Number(fd.get('budget'));
        onSend(hostId, dst, payloadBytes, budget);
      }}
    >
      <div className="section-title">亲手发一帧（虚构教学帧）</div>
      <Field label="目的 MAC">
        <input className="input mono" name="dst" list="mac-list" placeholder="02:00:.. 或 ff:ff:ff:ff:ff:ff" required />
        <datalist id="mac-list">
          {others.map((h) => (
            <option key={h.id} value={h.mac}>
              {h.name}
            </option>
          ))}
          <option value="ff:ff:ff:ff:ff:ff">广播</option>
        </datalist>
      </Field>
      <div className="field-row">
        <Field label="载荷字节数（正整数）">
          <input className="input" name="bytes" type="number" min={1} step={1} defaultValue={10} required />
        </Field>
        <Field label="转发预算（教学字段）">
          <input className="input" name="budget" type="number" min={0} step={1} defaultValue={8} required />
        </Field>
      </div>
      <div className="hint">
        源 MAC 自动取本机 {mac}；转发预算不是标准以太帧字段，预算为 0 的帧到交换机即丢弃。
      </div>
      <button className="btn btn-primary btn-block" type="submit">发送帧</button>
    </form>
  );
}

function SwitchInspector({ sw }: { sw: SwitchConfig }) {
  const { updateSwitch, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.switchRuntime[sw.id];
  const br = project.bridgeRuntime[sw.id];
  const tree = project.coordinator.enabled ? project.coordinator.active : null;
  const role = tree?.roles[sw.id];
  const blockedPorts = new Set<number>();
  if (project.coordinator.enabled) {
    for (let p = 0; p < sw.portCount; p++) {
      const link = project.links.find(
        (l) => (l.a.deviceId === sw.id && l.a.port === p) || (l.b.deviceId === sw.id && l.b.port === p),
      );
      if (!link) continue;
      const peerId = link.a.deviceId === sw.id ? link.b.deviceId : link.a.deviceId;
      const peer = project.devices.find((d) => d.id === peerId);
      if (peer?.kind !== 'switch') continue;
      const isTreeEdge = tree?.edges.some(
        (e) =>
          (e.childId === sw.id && e.childPort === p) ||
          (e.parentId === sw.id && e.parentPort === p) ||
          (e.childId === peerId && e.childPort === (link.a.deviceId === sw.id ? link.b.port : link.a.port)) ||
          (e.parentId === peerId && e.parentPort === (link.a.deviceId === sw.id ? link.b.port : link.a.port)),
      );
      const isParent = role?.parent?.port === p;
      if (!isTreeEdge && !isParent) blockedPorts.add(p);
    }
  }
  return (
    <div className="inspector-body">
      <Field label="交换机名">
        <input className="input" defaultValue={sw.name} onBlur={(e) => updateSwitch(sw.id, { name: e.target.value })} />
      </Field>
      <Field label="桥编号（唯一可排序，越小越优先当根）">
        <input
          className="input"
          type="number"
          min={1}
          defaultValue={sw.bridgeId}
          onBlur={(e) => updateSwitch(sw.id, { bridgeId: Number(e.target.value) })}
        />
      </Field>
      <div className="field-row">
        <Field label="端口数">
          <input
            className="input"
            type="number"
            min={1}
            max={24}
            defaultValue={sw.portCount}
            onChange={(e) => updateSwitch(sw.id, { portCount: Number(e.target.value) })}
          />
        </Field>
        <Field label="总缓冲（副本数）">
          <input
            className="input"
            type="number"
            min={1}
            defaultValue={sw.bufferCapacity}
            onChange={(e) => updateSwitch(sw.id, { bufferCapacity: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Field label={`学习寿命（ms）—— 随工程保存`}>
        <input
          className="input"
          type="number"
          min={1}
          defaultValue={sw.agingMs}
          onChange={(e) => updateSwitch(sw.id, { agingMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="队列模型">
        <select
          className="select"
          value={sw.queueModel}
          onChange={(e) => updateSwitch(sw.id, { queueModel: e.target.value as SwitchConfig['queueModel'] })}
        >
          <option value="per-port">每出口 FIFO（可并发，无队头阻塞）</option>
          <option value="shared">共享 FIFO（单发送器，存在队头阻塞）</option>
        </select>
      </Field>

      {project.coordinator.enabled && (
        <>
          <div className="section-title">无环转发协议角色</div>
          <div className="overview-card">
            <div>纪元 {project.coordinator.epoch} · {project.coordinator.paused ? '数据面暂停' : '数据树已采用'}</div>
            {role ? (
              <>
                <div>分量根 {role.componentRoot} · 到根距离 {role.rootDistance}</div>
                <div>{role.parent ? `父边：本地端口 ${role.parent.port} → ${project.devices.find((d) => d.id === role.parent!.parentId)?.name}` : '本分量的根（无父边）'}</div>
              </>
            ) : (
              <div className="empty">当前数据树中无本机角色（可能尚未收敛）</div>
            )}
            {br && br.best.length > 0 && (
              <div className="mono">
                本地候选：{br.best.map((b) => `根${b.rootBridgeId}/距${b.distance}`).join('，')}
              </div>
            )}
            {blockedPorts.size > 0 && <div className="warn-text">阻塞端口：{[...blockedPorts].join(', ')}（非树边，仅承载控制消息）</div>}
          </div>
        </>
      )}

      <div className="section-title">MAC 学习表（{rt?.table.length ?? 0}）</div>
      <table className="mini-table">
        <thead>
          <tr><th>MAC</th><th>端口</th><th>学习时刻</th><th>老化时刻</th></tr>
        </thead>
        <tbody>
          {rt?.table.map((e) => (
            <tr key={e.mac}>
              <td className="mono">{e.mac}</td>
              <td>{e.port}</td>
              <td>{e.learnedAt}</td>
              <td>{e.learnedAt + sw.agingMs}</td>
            </tr>
          ))}
          {(!rt || rt.table.length === 0) && (
            <tr><td colSpan={4} className="empty">暂无学习项（只从实际到达的帧学习）</td></tr>
          )}
        </tbody>
      </table>

      <div className="section-title">
        端口与队列（缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}）
      </div>
      {Array.from({ length: sw.portCount }, (_, port) => {
        const link = project.links.find(
          (l) =>
            (l.a.deviceId === sw.id && l.a.port === port) ||
            (l.b.deviceId === sw.id && l.b.port === port),
        );
        const q = sw.queueModel === 'shared' ? rt?.sharedQueue.filter((qf) => qf.outPort === port) : rt?.portQueues[port];
        const tx = rt?.transmitting[port];
        return (
          <div key={port} className="port-row">
            <div className="port-row-head">
              <b>端口 {port}</b>
              {link ? (
                <>
                  <span className={link.connected ? 'tag tag-ok' : 'tag tag-bad'}>
                    {link.connected ? '已接通' : '已断开'}
                  </span>
                  <button className="btn btn-small" onClick={() => toggleLinkConnected(link.id)}>
                    {link.connected ? '拔线' : '重插'}
                  </button>
                </>
              ) : (
                <span className="tag">空闲</span>
              )}
              {tx && <span className="tag tag-busy">发送中→{tx.finishAt}ms</span>}
            </div>
            <div className="queue-row">
              {(q ?? []).map((qf) => (
                <span key={qf.copyId} className="queue-chip" title={`帧 #${qf.frame.frameNo}，预算 ${qf.frame.budget}`}>
                  #{qf.frame.frameNo}
                </span>
              ))}
              {(!q || q.length === 0) && !tx && <span className="empty">队列空</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LinkInspector({ link }: { link: LinkConfig }) {
  const { updateLink, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const da = project.devices.find((d) => d.id === link.a.deviceId);
  const db = project.devices.find((d) => d.id === link.b.deviceId);
  return (
    <div className="inspector-body">
      <div className="hint">
        全双工点对点链路：{da?.name}(端口{link.a.port}) ⇄ {db?.name}(端口{link.b.port})
      </div>
      <Field label="速率（字节/毫秒，正数）">
        <input
          className="input"
          type="number"
          min={0.0001}
          step="0.1"
          defaultValue={link.rateBytesPerMs}
          onChange={(e) => updateLink(link.id, { rateBytesPerMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="传播延迟（非负整数毫秒）">
        <input
          className="input"
          type="number"
          min={0}
          step={1}
          defaultValue={link.propagationMs}
          onChange={(e) => updateLink(link.id, { propagationMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="链路成本（正整数，仅构树时使用）">
        <input
          className="input"
          type="number"
          min={1}
          step={1}
          defaultValue={link.cost}
          onChange={(e) => updateLink(link.id, { cost: Number(e.target.value) })}
        />
      </Field>
      <div className="hint">
        示例：10 字节载荷在当前链路上序列化耗时 = ceil(10 / {link.rateBytesPerMs}) ={' '}
        {serializationMs(10, link.rateBytesPerMs)}ms，另加传播 {link.propagationMs}ms。
        本模型忽略帧头序列化开销，完整帧到达才处理。
      </div>
      <button className="btn btn-block" onClick={() => toggleLinkConnected(link.id)}>
        {link.connected ? '拔线（在途帧丢弃，重插不复活）' : '重新接通（不复活旧帧）'}
      </button>
    </div>
  );
}

export function Inspector() {
  const selection = useLab((s) => s.selection);
  const project = useLab((s) => s.project);
  const device = selection?.type === 'device' ? project.devices.find((d) => d.id === selection.id) : undefined;
  const link = selection?.type === 'link' ? project.links.find((l) => l.id === selection.id) : undefined;

  return (
    <aside className="inspector">
      <div className="panel-title">检视器</div>
      {device?.kind === 'host' && <HostInspector host={device} />}
      {device?.kind === 'switch' && <SwitchInspector sw={device} />}
      {link && <LinkInspector link={link} />}
      {!device && !link && (
        <div className="inspector-body">
          <div className="hint">
            点选画布中的主机、交换机或链路查看与编辑参数。接线时先用「接线」工具点第一个端口，再点第二个端口。
          </div>
          <div className="section-title">交换机总览</div>
          {project.devices.filter((d) => d.kind === 'switch').map((d) => {
            const sw = d as SwitchConfig;
            const rt = project.switchRuntime[sw.id];
            return (
              <div key={sw.id} className="overview-card">
                <b>{sw.name}</b>
                <div>学习项 {rt?.table.length ?? 0} · 缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}</div>
                <div>{sw.queueModel === 'shared' ? '共享 FIFO（队头阻塞可见）' : '每出口 FIFO（端口并发）'}</div>
              </div>
            );
          })}
          {project.devices.every((d) => d.kind !== 'switch') && <div className="empty">工程中还没有交换机</div>}
        </div>
      )}
    </aside>
  );
}
