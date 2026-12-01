import { useRef, useState } from 'react';
import { useLab } from '../state/labStore';
import { DeviceConfig, InFlightFrame } from '../sim/types';
import {
  frameColor,
  getPortPos,
  HOST_H,
  HOST_W,
  lerp,
  packetProgress,
  Point,
  PORT_R,
  SW_H,
  SW_W,
} from './geometry';

interface DragState {
  id: string;
  offsetX: number;
  offsetY: number;
}

export function Canvas() {
  const svgRef = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);

  const project = useLab((s) => s.project);
  const tool = useLab((s) => s.tool);
  const selection = useLab((s) => s.selection);
  const linkStart = useLab((s) => s.linkStart);
  const tracked = useLab((s) => s.trackedFrameNo);
  const {
    setSelection,
    moveDevice,
    addHostAt,
    addSwitchAt,
    clickPort,
    cancelLinkStart,
    removeDeviceById,
    removeLinkById,
  } = useLab.getState();

  const protoOn = project.coordinator.enabled;
  const tree = protoOn ? project.coordinator.active : null;

  /** 判断一条链路当前在数据树上的状态：tree / blocked / host */
  const linkTreeState = (l: (typeof project.links)[number]): 'tree' | 'blocked' | 'host' | 'down' => {
    if (!l.connected) return 'down';
    const da = project.devices.find((d) => d.id === l.a.deviceId);
    const db = project.devices.find((d) => d.id === l.b.deviceId);
    if (!da || !db || da.kind !== 'switch' || db.kind !== 'switch') return 'host';
    if (!tree) return 'blocked';
    const isEdge = tree.edges.some(
      (e) =>
        (e.childId === da.id && e.childPort === l.a.port && e.parentId === db.id && e.parentPort === l.b.port) ||
        (e.childId === db.id && e.childPort === l.b.port && e.parentId === da.id && e.parentPort === l.a.port),
    );
    return isEdge ? 'tree' : 'blocked';
  };

  const toSvgPoint = (e: React.PointerEvent): Point => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    return pt.matrixTransform(svg.getScreenCTM()!.inverse());
  };

  const onBackgroundClick = (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget) return;
    const p = toSvgPoint(e);
    if (tool === 'host') addHostAt(p.x - HOST_W / 2, p.y - HOST_H / 2);
    else if (tool === 'switch') addSwitchAt(p.x - SW_W / 2, p.y - SW_H / 2);
    else {
      setSelection(null);
      cancelLinkStart();
    }
  };

  const onDevicePointerDown = (e: React.PointerEvent, d: DeviceConfig) => {
    e.stopPropagation();
    if (tool === 'delete') {
      removeDeviceById(d.id);
      return;
    }
    setSelection({ type: 'device', id: d.id });
    if (tool === 'select') {
      const p = toSvgPoint(e);
      setDrag({ id: d.id, offsetX: p.x - d.x, offsetY: p.y - d.y });
      (e.target as Element).setPointerCapture?.(e.pointerId);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = toSvgPoint(e);
    setCursor(p);
    if (drag) moveDevice(drag.id, p.x - drag.offsetX, p.y - drag.offsetY);
  };

  const onPointerUp = () => setDrag(null);

  const onPortClick = (e: React.PointerEvent, deviceId: string, port: number) => {
    e.stopPropagation();
    if (tool !== 'link') {
      // 非接线工具下点端口等同于选中所属设备
      setSelection({ type: 'device', id: deviceId });
      return;
    }
    clickPort(deviceId, port);
  };

  const onLinkClick = (e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    if (tool === 'delete') removeLinkById(id);
    else setSelection({ type: 'link', id });
  };

  const endpointOf = (f: InFlightFrame): { a: Point; b: Point } => {
    const fromDev = project.devices.find((d) => d.id === f.from.deviceId)!;
    const toDev = project.devices.find((d) => d.id === f.to.deviceId)!;
    return { a: getPortPos(fromDev, f.from.port), b: getPortPos(toDev, f.to.port) };
  };

  return (
    <svg
      ref={svgRef}
      className="canvas"
      viewBox="0 0 1200 720"
      onPointerDown={onBackgroundClick}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      <defs>
        <pattern id="grid" width="30" height="30" patternUnits="userSpaceOnUse">
          <path d="M 30 0 L 0 0 0 30" fill="none" stroke="#1e293b" strokeWidth="0.6" />
        </pattern>
        <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
          <path d="M0,0 L6,3 L0,6 Z" fill="#64748b" />
        </marker>
      </defs>
      <rect width="1200" height="720" fill="url(#grid)" />

      {/* 链路 */}
      {project.links.map((l) => {
        const da = project.devices.find((d) => d.id === l.a.deviceId)!;
        const db = project.devices.find((d) => d.id === l.b.deviceId)!;
        const a = getPortPos(da, l.a.port);
        const b = getPortPos(db, l.b.port);
        const selected = selection?.type === 'link' && selection.id === l.id;
        const ts = linkTreeState(l);
        const treeCls = protoOn ? ` link-tree-${ts}` : '';
        return (
          <g key={l.id} className="link-group">
            <line
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              className={`link ${l.connected ? '' : 'link-down'} ${selected ? 'link-selected' : ''}${treeCls}`}
              onPointerDown={(e) => onLinkClick(e, l.id)}
            />
            <text
              x={(a.x + b.x) / 2}
              y={(a.y + b.y) / 2 - 8}
              className="link-label"
              onPointerDown={(e) => onLinkClick(e, l.id)}
            >
              {l.rateBytesPerMs}B/ms · {l.propagationMs}ms · 成本 {l.cost}
              {protoOn && ts === 'tree' ? ' · 树边' : ''}
              {protoOn && ts === 'blocked' ? ' · 阻塞' : ''}
              {l.connected ? '' : ' · 已断开'}
            </text>
          </g>
        );
      })}

      {/* 在途控制消息（不占用户缓冲，按链路传播延迟移动） */}
      {protoOn &&
        project.ctrlInFlight.map((m) => {
          const fromDev = project.devices.find((d) => d.id === m.from.deviceId);
          const toDev = project.devices.find((d) => d.id === m.to.deviceId);
          if (!fromDev || !toDev) return null;
          const a = m.from.deviceId === '__coordinator' ? null : getPortPos(fromDev, m.from.port);
          const b = m.to.deviceId === '__coordinator' ? null : getPortPos(toDev, m.to.port);
          // 协调器消息无物理位置：在途经设备上方画一个向上的小标记
          const pos = a && b
            ? lerp(a, b, packetProgress(m.sentAt, m.arriveAt, project.now))
            : a ?? b!;
          return (
            <g key={`ctrl-${m.id}`} className="ctrl-msg">
              <rect x={pos.x - 5} y={pos.y - 5} width={10} height={10} rx={2} />
              <text x={pos.x} y={pos.y - 9} className="ctrl-msg-label">
                {m.kind === 'advertisement' ? 'ADV' : m.kind === 'tree-proposal' ? 'TREE' : m.kind === 'topology-report' ? 'RPT' : m.kind === 'proposal-ack' ? 'ACK' : 'REQ'}
              </text>
            </g>
          );
        })}

      {/* 连线拖拽辅助线 */}
      {linkStart && cursor && (() => {
        const d = project.devices.find((x) => x.id === linkStart.deviceId)!;
        const a = getPortPos(d, linkStart.port);
        return <line x1={a.x} y1={a.y} x2={cursor.x} y2={cursor.y} className="link-preview" />;
      })()}

      {/* 在途帧（按当前模拟时钟定位） */}
      {project.inFlight.map((f) => {
        const { a, b } = endpointOf(f);
        const t = packetProgress(f.sentAt, f.arriveAt, project.now);
        const pos = lerp(a, b, t);
        const isTracked = tracked === f.frame.frameNo;
        return (
          <g key={f.copyId} className="inflight">
            <circle
              cx={pos.x}
              cy={pos.y}
              r={isTracked ? 11 : 8}
              fill={frameColor(f.frame.frameNo)}
              stroke={isTracked ? '#f8fafc' : '#0f172a'}
              strokeWidth={isTracked ? 2 : 1}
            />
            <text x={pos.x} y={pos.y + 3.5} className="inflight-label">
              {f.frame.frameNo}
            </text>
          </g>
        );
      })}

      {/* 设备 */}
      {project.devices.map((d) => {
        const selected = selection?.type === 'device' && selection.id === d.id;
        const w = d.kind === 'host' ? HOST_W : SW_W;
        const h = d.kind === 'host' ? HOST_H : SW_H;
        return (
          <g
            key={d.id}
            className={`device ${selected ? 'device-selected' : ''}`}
            onPointerDown={(e) => onDevicePointerDown(e, d)}
          >
            <rect x={d.x} y={d.y} width={w} height={h} rx={8} className={`device-rect device-${d.kind}`} />
            <text x={d.x + w / 2} y={d.y + 20} className="device-name">
              {d.name}
            </text>
            {d.kind === 'host' ? (
              <>
                <text x={d.x + w / 2} y={d.y + 38} className="device-sub">主机</text>
                <text x={d.x + w / 2} y={d.y + 52} className="device-mac">{d.mac}</text>
                <circle
                  cx={d.x + w}
                  cy={d.y + h / 2}
                  r={PORT_R}
                  className={`port ${linkStart?.deviceId === d.id ? 'port-active' : ''}`}
                  onPointerDown={(e) => onPortClick(e, d.id, 0)}
                />
              </>
            ) : (
              <>
                <text x={d.x + w / 2} y={d.y + 36} className="device-sub">
                  桥 #{d.bridgeId} · {d.queueModel === 'shared' ? '共享FIFO' : '每出口FIFO'}
                </text>
                <text x={d.x + w / 2} y={d.y + 52} className="device-sub">
                  缓冲 {project.switchRuntime[d.id]?.bufferUsed ?? 0}/{d.bufferCapacity} · 老化 {d.agingMs}ms
                </text>
                {Array.from({ length: d.portCount }, (_, port) => {
                  const pp = getPortPos(d, port);
                  const link = project.links.find(
                    (l) =>
                      (l.a.deviceId === d.id && l.a.port === port) ||
                      (l.b.deviceId === d.id && l.b.port === port),
                  );
                  return (
                    <g key={port}>
                      <circle
                        cx={pp.x}
                        cy={pp.y}
                        r={PORT_R}
                        className={`port ${link ? '' : 'port-free'} ${linkStart?.deviceId === d.id && linkStart.port === port ? 'port-active' : ''}`}
                        onPointerDown={(e) => onPortClick(e, d.id, port)}
                      />
                      <text x={pp.x} y={pp.y + 20} className="port-no">
                        {port}
                      </text>
                    </g>
                  );
                })}
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}
