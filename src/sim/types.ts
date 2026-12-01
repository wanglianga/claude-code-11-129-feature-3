// 实验台核心数据类型定义。
// 所有帧均为内存中的虚构教学帧，不读取或发送任何真实网卡流量。

/** 设备类型：主机或交换机 */
export type DeviceKind = 'host' | 'switch';

/** 交换机队列模型：共享 FIFO（存在队头阻塞）或每出口独立 FIFO（可并发） */
export type QueueModel = 'shared' | 'per-port';

/** 48 位 MAC 地址，统一存为小写、冒号分隔十六进制，如 0a:1b:2c:3d:4e:5f */
export type MacAddress = string;

export const BROADCAST_MAC: MacAddress = 'ff:ff:ff:ff:ff:ff';

export interface HostConfig {
  kind: 'host';
  id: string;
  name: string;
  mac: MacAddress;
  x: number;
  y: number;
}

export interface SwitchConfig {
  kind: 'switch';
  id: string;
  name: string;
  x: number;
  y: number;
  /**
   * 唯一且可排序的交换机编号（桥编号）。
   * 无环转发教学协议用它选根：每个连通分量取编号最小的交换机为根。
   */
  bridgeId: number;
  /** 交换机端口数（编号 0..portCount-1） */
  portCount: number;
  /** 总缓冲容量，按帧副本数计 */
  bufferCapacity: number;
  /** 队列模型：共享 FIFO 或每出口 FIFO */
  queueModel: QueueModel;
  /** 学习项寿命（毫秒），到点未刷新即老化 */
  agingMs: number;
}

export type DeviceConfig = HostConfig | SwitchConfig;

/**
 * 点对点全双工链路。
 * 每个方向独立计时：序列化耗时 = ceil(载荷字节数 / 每毫秒速率) 毫秒，
 * 再加整数毫秒传播延迟；本教学模型忽略帧头序列化开销。
 */
export interface LinkConfig {
  id: string;
  a: { deviceId: string; port: number };
  b: { deviceId: string; port: number };
  /** 每毫秒可序列化的字节数（正数） */
  rateBytesPerMs: number;
  /** 传播延迟（非负整数毫秒） */
  propagationMs: number;
  /**
   * 链路成本（正整数），仅无环转发教学协议构树时使用；
   * 与数据面的速率/传播延迟互不影响。
   */
  cost: number;
  /** 是否处于接通状态；拔线后在途帧丢弃，重插不复活 */
  connected: boolean;
}

/** 教学帧（虚构，非标准以太帧的完整实现，仅保留二层教学所需字段） */
export interface Frame {
  /** 本次实验唯一编号 */
  frameNo: number;
  src: MacAddress;
  dst: MacAddress;
  /** 有效载荷字节数，必须为正整数 */
  payloadBytes: number;
  /**
   * 转发预算：教学专用字段，标准以太帧中不存在。
   * 交换机收到预算为 0 的帧即丢弃；否则所有转发副本统一减 1。
   */
  budget: number;
  /**
   * 发送时无环转发协议的纪元号。拓扑每变化一次纪元 +1；
   * 旧纪元的数据帧到达交换机或主机时一律丢弃，防止混用两棵树。
   * 协议未启用时恒为 0。
   */
  epoch: number;
}

/** 一条学习表项 */
export interface LearningEntry {
  mac: MacAddress;
  port: number;
  /** 最后一次收到该源地址帧的模拟时刻（毫秒），老化以此为基准 */
  learnedAt: number;
}

/** 队列中缓冲的一个帧副本 */
export interface QueuedFrame {
  /** 同一原始帧在同一交换机内的副本标识 */
  copyId: string;
  frame: Frame;
  /** 进入缓冲的时刻 */
  enqueuedAt: number;
  /** 目标出口端口 */
  outPort: number;
}

/** 链路上正在传输的帧（某一方向） */
export interface InFlightFrame {
  copyId: string;
  /** 所在链路 id，拔线时据此丢弃在途帧 */
  linkId: string;
  frame: Frame;
  /** 发送方设备与端口 */
  from: { deviceId: string; port: number };
  /** 接收方设备与端口 */
  to: { deviceId: string; port: number };
  /** 帧完整到达（可被处理）的模拟时刻 */
  arriveAt: number;
  /** 开始发送的时刻（副本开始发送即释放缓冲） */
  sentAt: number;
}

/** 交换机内部可变运行态 */
export interface SwitchRuntime {
  /** MAC 学习表 */
  table: LearningEntry[];
  /** 共享 FIFO（queueModel = 'shared' 时使用） */
  sharedQueue: QueuedFrame[];
  /** 每出口 FIFO（queueModel = 'per-port' 时使用） */
  portQueues: QueuedFrame[][];
  /** 当前已占用缓冲（副本数） */
  bufferUsed: number;
  /** 各出口正在发送的副本及完成时刻；共享模型下整台交换机同时只发一帧 */
  transmitting: ({ copyId: string; frame: Frame; outPort: number; finishAt: number } | null)[];
}

export interface HostRuntime {
  /** 主机已完整收到的帧记录（用于界面展示与测试断言） */
  received: { frame: Frame; at: number; fromPort: number }[];
  /** 主机网卡出口占用到的时刻：单网卡 FIFO，同主机连发帧依次序列化 */
  linkBusyUntil: number;
}

// ---------------------------------------------------------------------------
// 无环转发教学协议（明确标为教学协议，不是真实 STP，也不与真实 STP 互通）
// ---------------------------------------------------------------------------

/** 构树方式：集中控制器按完整拓扑统一计算 / 交换机交换带纪元的距离通告逐步收敛 */
export type TreeMode = 'central' | 'distributed';

/** 父边：本交换机经由哪个本地端口、对端是哪台交换机；根为 null */
export interface ParentEdge {
  /** 本端端口 */
  port: number;
  /** 父交换机 id */
  parentId: string;
}

/** 一条父边（树边），全局唯一键为较小桥编号那一端视角（childId, childPort） */
export interface TreeEdge {
  childId: string;
  /** 子端本端端口 */
  childPort: number;
  parentId: string;
  /** 父端本端端口（树边在父交换机上的端口） */
  parentPort: number;
  /** 该边成本 */
  cost: number;
}

/** 一台交换机在某个树快照中的角色（含仅连接主机、自成分量根的孤立交换机） */
export interface TreeRole {
  switchId: string;
  bridgeId: number;
  /** 所属分量编号（= 分量内最小桥编号） */
  componentRoot: number;
  /** 到根总代价；根为 0 */
  rootDistance: number;
  /** 父边；根为 null */
  parent: ParentEdge | null;
}

/** 一棵候选树 / 当前数据树 */
export interface TreeSnapshot {
  /** 所属纪元 */
  epoch: number;
  /** 生成该快照的模拟时刻 */
  computedAt: number;
  /** 参与的交换机（按 bridgeId 升序） */
  roles: Record<string, TreeRole>;
  /** 父边集合（即树边），按父边定义去重 */
  edges: TreeEdge[];
}

/** 控制消息类型 */
export type CtrlKind =
  | 'topology-request' // 集中：控制器向交换机请求拓扑报告
  | 'topology-report' // 集中：交换机回报本地邻居与链路成本
  | 'tree-proposal' // 集中：控制器下发完整父边集合
  | 'advertisement' // 分布：交换机向邻居通告（根, 距离, 自编号）
  | 'proposal-ack'; // 分布：交换机向本地协调器上报已稳定的父边

/** 一条在链路上传输的控制消息（可靠：不丢、按链路传播延迟到达，不占用户缓冲） */
export interface CtrlMessage {
  id: number;
  epoch: number;
  kind: CtrlKind;
  linkId: string;
  from: { deviceId: string; port: number };
  to: { deviceId: string; port: number };
  sentAt: number;
  arriveAt: number;
  /** 携带的内容（按 kind 解释） */
  payload: Record<string, unknown>;
}

/** 分布式模式下交换机对某根候选（根桥编号）的本地最优距离记录 */
export interface AdvRecord {
  rootBridgeId: number;
  distance: number;
  /** 下一跳交换机 id（邻居桥编号），根为自身 */
  nextHopId: string | null;
  /** 下一跳所经本地端口 */
  nextHopPort: number | null;
  /** 到根的路径（含自身与根，仅桥编号），用于拒绝成环的旧路径 */
  path: number[];
}

/** 交换机在无环转发协议中的运行态 */
export interface BridgeRuntime {
  /** 是否参与构树（至少一条已接通链路连向另一台交换机） */
  participating: boolean;
  /** 当前纪元视图（分布式模式下本地可能暂时落后于全局） */
  viewEpoch: number;
  /** 已稳定并采用的纪元（数据面使用的树） */
  activeEpoch: number;
  /** 本机当前已稳定算出的父边（null 表示本机是根） */
  stableParent: ParentEdge | null;
  /** 本机在稳定树中的根距离 */
  stableDistance: number;
  /** 所属分量根桥编号（稳定时） */
  stableRoot: number;
  /** 已收到的各根候选最优距离（分布式） */
  best: AdvRecord[];
  /** 已向协调器上报过提案确认的纪元 */
  ackedEpoch: number;
  /** 连续未变化的通告轮数（分布式稳定性判定；收到一轮不算结束） */
  stableRounds: number;
  /** 已向协调器发送过拓扑报告的纪元（集中模式） */
  reportedEpoch: number;
  /** 本纪元已收到过通告的邻居交换机 id */
  heardFrom: string[];
  /** 上一次评估时的 best 签名，用于判断是否安静了一整轮 */
  lastBestSig: string;
}

/** 集中控制器运行态 */
export interface CoordinatorState {
  /** 是否启用无环转发模式（false 时退化为原始学习型二层转发） */
  enabled: boolean;
  mode: TreeMode;
  /** 控制消息在每条链路上的传播延迟（毫秒，正整数） */
  ctrlDelayMs: number;
  /** 全局纪元：拓扑每变化一次 +1 */
  epoch: number;
  /** 全局纪元首次变化时刻 */
  epochStartedAt: number;
  /** 当前纪元下待采用的树（完整计算完成后写入） */
  proposed: TreeSnapshot | null;
  /** 当前纪元下已统一采用的数据树 */
  active: TreeSnapshot | null;
  /** 屏障：已确认采用当前待采用树的交换机 */
  acked: string[];
  /** 数据面是否暂停（拓扑变化后至屏障完成为止） */
  paused: boolean;
  /** 何时进入暂停（模拟时刻） */
  pauseBeganAt: number | null;
  /** 累计暂停时长 */
  totalPauseMs: number;
  /** 最近一次恢复时刻 */
  lastResumeAt: number | null;
  /** 集中模式：本纪元已收集到拓扑报告的交换机 */
  reports: string[];
  /** 集中模式：本纪元是否已下发提案 */
  proposalSent: boolean;
  /** 分布式模式：本纪元已向本地协调器上报稳定结果的交换机 */
  reported: string[];
  /** 分布式模式：各交换机上报的稳定父边，用于与目标树逐条核对 */
  reportedEdges: Record<
    string,
    { root: number | null; distance: number | null; parentId: string | null; parentPort: number | null }
  >;
  /** 本纪元已作废的中途计算次数（拔线导致） */
  discarded: number;
  /** 控制消息计数 */
  ctrlSent: number;
  ctrlDelivered: number;
  /** 分布式：下一次周期通告时刻 */
  nextTickAt: number | null;
  /** 控制消息 id 计数器 */
  nextCtrlId: number;
  /** 分布式核对目标树连续不一致的轮数（防御性上限） */
  mismatchRounds: number;
  /** 已采用的树被拓扑变化淘汰的次数（旧计算作废） */
  staleTrees: number;
}



/** 日志事件种类 */
export type LogKind =
  | 'send'        // 主机发出帧
  | 'tx-done'     // 出口完成序列化（发送器释放）
  | 'arrive'      // 帧完整到达某设备
  | 'learn'       // 学习 / 刷新学习项
  | 'move'        // 地址移动，覆盖旧端口
  | 'unicast'     // 已知单播转发
  | 'flood'       // 未知 / 广播洪泛
  | 'drop-budget' // 预算耗尽丢弃
  | 'drop-buffer' // 缓冲不足整帧丢弃
  | 'drop-same-port' // 目的学习项指向入口，丢弃
  | 'drop-nolink' // 目标出口无可用链路，丢弃
  | 'drop-input'  // 从断开端口到达（理论上不会出现，留作防御）
  | 'drop-tree'   // 无环模式：帧会被从非树边送出，丢弃
  | 'drop-epoch'  // 无环模式：旧纪元在途数据到达，丢弃
  | 'drop-paused' // 无环模式：屏障未完成期间的新数据，丢弃
  | 'age'         // 学习项老化
  | 'deliver'     // 帧交付主机
  | 'link-down'   // 拔线，在途帧丢弃
  | 'link-up'     // 重插（不复活在途帧）
  // ---- 无环转发教学协议 ----
  | 'epoch'       // 拓扑变化，进入新纪元
  | 'ctrl'        // 控制消息发出/到达
  | 'tree-propose' // 完成待采用树的计算
  | 'tree-adopt'  // 待采用树被统一采用（屏障完成）
  | 'pause'       // 数据面暂停
  | 'resume'      // 数据面恢复
  | 'tree-mismatch'; // 目标树核对不一致 / 中途计算作废

export interface LogEvent {
  /** 事件序号（暂停/恢复后保持连续） */
  seq: number;
  /** 模拟时刻（毫秒） */
  time: number;
  kind: LogKind;
  deviceId?: string;
  port?: number;
  frameNo?: number;
  detail: string;
}

/** 一帧从发出到交付/丢弃的逐跳记录 */
export interface HopRecord {
  frameNo: number;
  /** 网络范围内的副本序号，便于区分洪泛出的多个副本 */
  copyId: string;
  at: number;
  deviceId: string;
  inPort: number | null; // 主机发出时为 null
  action: LogKind;
  outPorts: number[];
  note: string;
}

/** 可整体持久化的工程（拓扑 + 运行态 + 时钟） */
export interface Project {
  version: 1;
  name: string;
  devices: DeviceConfig[];
  links: LinkConfig[];
  /** 学习寿命等链路参数均随工程保存 —— 学习寿命位于交换机配置内 */
  nextFrameNo: number;
  nextEventSeq: number;
  /** 副本 id 分配计数器，保证网络范围内 copyId 唯一 */
  nextCopyId: number;
  now: number;
  switchRuntime: Record<string, SwitchRuntime>;
  hostRuntime: Record<string, HostRuntime>;
  inFlight: InFlightFrame[];
  logs: LogEvent[];
  hops: HopRecord[];
  /** 已发帧档案（发帧面板历史） */
  sentFrames: { frame: Frame; at: number; fromHostId: string }[];
  // ---- 无环转发教学协议（随工程整体保存，恢复后屏障状态一致） ----
  /** 每台交换机在协议中的运行态 */
  bridgeRuntime: Record<string, BridgeRuntime>;
  /** 集中控制器 / 本地协调器状态 */
  coordinator: CoordinatorState;
  /** 网络范围内在途控制消息 */
  ctrlInFlight: CtrlMessage[];
  /** 控制器与交换机的控制消息流水（仅保留最近若干条，界面展示） */
  ctrlLog: { id: number; epoch: number; kind: CtrlKind; at: number; fromName: string; toName: string; detail: string }[];
}
