import { useLab } from '../state/labStore';

/** 控制消息流水：浮在画布右下角，展示最近若干条真实发送/到达的控制消息 */
export function CtrlLogPanel() {
  const project = useLab((s) => s.project);
  if (!project.coordinator.enabled) return null;
  const rows = project.ctrlLog.slice(-30).reverse();
  return (
    <div className="ctrl-log">
      <div className="tree-col-title">控制消息流水（最近 {rows.length} 条，不占用户缓冲）</div>
      <div className="ctrl-log-scroll">
        {rows.map((r) => (
          <div key={`${r.id}-${r.at}-${r.detail.length}`} className="ctrl-log-row">
            <span className="mono">#{r.id}</span>
            <span className="mono">E{r.epoch}</span>
            <span className="mono">{r.at}ms</span>
            <span>{r.fromName} → {r.toName}</span>
            <span className="ctrl-log-detail">{r.detail}</span>
          </div>
        ))}
        {rows.length === 0 && <div className="empty">暂无控制消息；启用无环转发或改变拓扑后生成</div>}
      </div>
    </div>
  );
}
