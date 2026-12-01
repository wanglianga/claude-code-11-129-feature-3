import { Engine } from './engine';
import {
  BridgeRuntime,
  CoordinatorState,
  DeviceConfig,
  HostConfig,
  HostRuntime,
  LinkConfig,
  Project,
  SwitchConfig,
  SwitchRuntime,
} from './types';
import { macFromIndex } from './validation';

let seq = 1;
export function uid(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

export function createSwitchRuntime(sw: SwitchConfig): SwitchRuntime {
  return {
    table: [],
    sharedQueue: [],
    portQueues: Array.from({ length: sw.portCount }, () => []),
    bufferUsed: 0,
    transmitting: Array.from({ length: sw.portCount }, () => null),
  };
}

export function createHostRuntime(): HostRuntime {
  return { received: [], linkBusyUntil: 0 };
}

export function createBridgeRuntime(): BridgeRuntime {
  return {
    participating: false,
    viewEpoch: 0,
    activeEpoch: 0,
    stableParent: null,
    stableDistance: 0,
    stableRoot: 0,
    best: [],
    ackedEpoch: 0,
    stableRounds: 0,
    reportedEpoch: 0,
    heardFrom: [],
    lastBestSig: '',
  };
}

export function createCoordinatorState(): CoordinatorState {
  return {
    enabled: false,
    mode: 'central',
    ctrlDelayMs: 5,
    epoch: 0,
    epochStartedAt: 0,
    proposed: null,
    active: null,
    acked: [],
    paused: false,
    pauseBeganAt: null,
    totalPauseMs: 0,
    lastResumeAt: null,
    reports: [],
    proposalSent: false,
    reported: [],
    reportedEdges: {},
    discarded: 0,
    ctrlSent: 0,
    ctrlDelivered: 0,
    nextTickAt: null,
    nextCtrlId: 1,
    mismatchRounds: 0,
    staleTrees: 0,
  };
}

export function createProject(name = '未命名工程'): Project {
  return {
    version: 1,
    name,
    devices: [],
    links: [],
    nextFrameNo: 1,
    nextEventSeq: 1,
    nextCopyId: 1,
    now: 0,
    switchRuntime: {},
    hostRuntime: {},
    inFlight: [],
    logs: [],
    hops: [],
    sentFrames: [],
    bridgeRuntime: {},
    coordinator: createCoordinatorState(),
    ctrlInFlight: [],
    ctrlLog: [],
  };
}

/** 深拷贝工程（暂停/恢复、撤销或测试隔离用；结构均为可序列化 JSON） */
export function cloneProject(p: Project): Project {
  return structuredClone(p);
}

export function makeHost(name: string, x: number, y: number, macIndex: number): HostConfig {
  return { kind: 'host', id: uid('h'), name, mac: macFromIndex(macIndex), x, y };
}

export function makeSwitch(
  name: string,
  x: number,
  y: number,
  bridgeId: number,
  opts: Partial<Pick<SwitchConfig, 'portCount' | 'bufferCapacity' | 'queueModel' | 'agingMs'>> = {},
): SwitchConfig {
  return {
    kind: 'switch',
    id: uid('s'),
    name,
    x,
    y,
    bridgeId,
    portCount: opts.portCount ?? 4,
    bufferCapacity: opts.bufferCapacity ?? 16,
    queueModel: opts.queueModel ?? 'per-port',
    agingMs: opts.agingMs ?? 1000,
  };
}

export function addDevice(project: Project, device: DeviceConfig): void {
  project.devices.push(device);
  if (device.kind === 'switch') {
    project.switchRuntime[device.id] = createSwitchRuntime(device);
    project.bridgeRuntime[device.id] = createBridgeRuntime();
  } else project.hostRuntime[device.id] = createHostRuntime();
}

export function removeDevice(project: Project, deviceId: string): void {
  project.links = project.links.filter(
    (l) => l.a.deviceId !== deviceId && l.b.deviceId !== deviceId,
  );
  project.devices = project.devices.filter((d) => d.id !== deviceId);
  delete project.switchRuntime[deviceId];
  delete project.hostRuntime[deviceId];
  delete project.bridgeRuntime[deviceId];
}

export function makeLink(
  a: { deviceId: string; port: number },
  b: { deviceId: string; port: number },
  rateBytesPerMs = 10,
  propagationMs = 1,
  cost = 1,
): LinkConfig {
  return { id: uid('l'), a, b, rateBytesPerMs, propagationMs, cost, connected: true };
}

export function addLink(project: Project, link: LinkConfig): string | null {
  const busy = project.links.some(
    (l) =>
      (l.a.deviceId === link.a.deviceId && l.a.port === link.a.port) ||
      (l.b.deviceId === link.b.deviceId && l.b.port === link.b.port) ||
      (l.a.deviceId === link.b.deviceId && l.a.port === link.b.port) ||
      (l.b.deviceId === link.a.deviceId && l.b.port === link.a.port),
  );
  if (busy) return '所选端口已被占用';
  project.links.push(link);
  return null;
}

export function removeLink(project: Project, linkId: string): void {
  project.links = project.links.filter((l) => l.id !== linkId);
}

/** 调整交换机端口数时同步运行态数组（UI 应阻止缩容到仍有接线的端口以下） */
export function resizeSwitchPorts(project: Project, sw: SwitchConfig, portCount: number): void {
  sw.portCount = portCount;
  const rt = project.switchRuntime[sw.id];
  if (!rt) return;
  while (rt.portQueues.length < portCount) rt.portQueues.push([]);
  rt.portQueues.length = portCount;
  while (rt.transmitting.length < portCount) rt.transmitting.push(null);
  rt.transmitting.length = portCount;
}

/** 清空所有模拟运行态，保留拓扑与链路/学习参数 */
export function resetSimulation(project: Project): void {
  project.now = 0;
  project.nextFrameNo = 1;
  project.nextEventSeq = 1;
  project.nextCopyId = 1;
  project.inFlight = [];
  project.logs = [];
  project.hops = [];
  project.sentFrames = [];
  project.ctrlInFlight = [];
  project.ctrlLog = [];
  const keepEnabled = project.coordinator.enabled;
  const keepMode = project.coordinator.mode;
  const keepDelay = project.coordinator.ctrlDelayMs;
  project.coordinator = createCoordinatorState();
  project.coordinator.enabled = keepEnabled;
  project.coordinator.mode = keepMode;
  project.coordinator.ctrlDelayMs = keepDelay;
  for (const d of project.devices) {
    if (d.kind === 'switch') {
      project.switchRuntime[d.id] = createSwitchRuntime(d);
      project.bridgeRuntime[d.id] = createBridgeRuntime();
    } else project.hostRuntime[d.id] = createHostRuntime();
  }
  // 未启用协议时无需初始化；启用时由调用方（store）在下一步触发首次收敛
}

export function engineOf(project: Project): Engine {
  return new Engine(project);
}
