import { useEffect, useState } from 'react';
import { Canvas } from './Canvas';
import { Inspector } from './Inspector';
import { LogPanel } from './LogPanel';
import { SimBar } from './SimBar';
import { Toolbar } from './Toolbar';
import { useLab } from '../state/labStore';
import { HelpModal } from './HelpModal';
import { TreePanel } from './TreePanel';
import { CtrlLogPanel } from './CtrlLogPanel';

export function App() {
  const notice = useLab((s) => s.notice);
  const autoSave = useLab((s) => s.autoSave);
  const protocolEnabled = useLab((s) => s.project.coordinator.enabled);
  const [helpOpen, setHelpOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const { setNotice, persistAutosave, refreshSaved } = useLab.getState();

  useEffect(() => {
    void refreshSaved();
  }, [refreshSaved]);

  // 启用协议时自动展开协议面板，便于观察待采用树/数据树/控制消息
  useEffect(() => {
    if (protocolEnabled) setTreeOpen(true);
  }, [protocolEnabled]);

  // 提示条自动消失
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(t);
  }, [notice, setNotice]);

  // 关闭页面前再保存一次完整现场（队列、学习表、时钟、事件序号、协议屏障状态）
  useEffect(() => {
    const onUnload = () => {
      if (autoSave) void persistAutosave();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [autoSave, persistAutosave]);

  return (
    <div className="app">
      <Toolbar />
      <SimBar treeOpen={treeOpen} onToggleTree={() => setTreeOpen((v) => !v)} />
      <div className="workspace">
        <div className="canvas-wrap">
          <Canvas />
          <CtrlLogPanel />
          <button className="btn help-fab" onClick={() => setHelpOpen(true)}>
            实验说明
          </button>
        </div>
        <Inspector />
      </div>
      {treeOpen && <TreePanel />}
      <LogPanel />
      {notice && (
        <div className="toast" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
      {helpOpen && <HelpModal onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
