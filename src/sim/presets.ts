import {
  addDevice,
  addLink,
  createProject,
  makeHost,
  makeLink,
  makeSwitch,
} from './project';
import { Project } from './types';

/**
 * 教学验证场景。每个 build() 返回一份全新工程，
 * 界面与测试都从这些工厂取得完全相同的起点。
 */
export interface ScenarioDef {
  id: string;
  title: string;
  description: string;
  /** 载入后自动开启无环转发教学协议时的初始构树方式；空表示保持普通二层转发 */
  protocol?: 'central' | 'distributed';
  build: () => Project;
}

const RATE = 10; // 字节/毫秒：10B 载荷恰好序列化 1ms
const PROP = 1; // 传播延迟 1ms

/** 场景 1：首次未知洪泛 —— 一台交换机接三台主机 */
function buildFlood(): Project {
  const p = createProject('场景1-首次未知洪泛');
  const sw = makeSwitch('SW1', 420, 200, 1, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/** 场景 2：学习后单播 —— 同拓扑，第二帧走已知端口 */
function buildUnicast(): Project {
  return buildFlood();
}

/** 场景 3：老化再洪泛 —— 学习寿命缩短到 30ms */
function buildAging(): Project {
  const p = buildFlood();
  p.name = '场景3-老化再洪泛';
  (p.devices.find((d) => d.kind === 'switch') as { agingMs: number }).agingMs = 30;
  return p;
}

/** 场景 4：地址换口 —— H1 先接端口 0，实验中改接到端口 3 */
function buildMove(): Project {
  const p = createProject('场景4-地址换口');
  const sw = makeSwitch('SW1', 420, 200, 1, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  [sw, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  return p;
}

/** 场景 5：缓冲不足 —— 缓冲仅 2 副本，洪泛需要 3 个，整帧丢弃 */
function buildBuffer(): Project {
  const p = createProject('场景5-缓冲不足');
  const sw = makeSwitch('SW1', 420, 200, 1, { portCount: 4, bufferCapacity: 2, agingMs: 1000 });
  const hosts = [1, 2, 3, 4].map((i) => makeHost(`H${i}`, 120, 80 + i * 110, i));
  [sw, ...hosts].forEach((d) => addDevice(p, d));
  hosts.forEach((h, i) =>
    addLink(p, makeLink({ deviceId: h.id, port: 0 }, { deviceId: sw.id, port: i }, RATE, PROP)),
  );
  return p;
}

/**
 * 场景 6：环路停止 —— 两台交换机用两条链路连成环，
 * 未启用无环转发时，未知洪泛会被反复复制，转发预算耗尽后逐跳停止。
 */
function buildLoop(): Project {
  const p = createProject('场景6-环路预算停止');
  const sw1 = makeSwitch('SW1', 300, 200, 1, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const sw2 = makeSwitch('SW2', 640, 200, 2, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const h1 = makeHost('H1', 100, 200, 1);
  const h2 = makeHost('H2', 840, 200, 2);
  [sw1, sw2, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw1.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw2.id, port: 0 }, RATE, PROP));
  // 两条交换机间链路构成二层环路
  addLink(p, makeLink({ deviceId: sw1.id, port: 1 }, { deviceId: sw2.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: sw1.id, port: 2 }, { deviceId: sw2.id, port: 2 }, RATE, PROP));
  return p;
}

/**
 * 队头阻塞对照场景：慢出口 Hslow（1 字节/毫秒）排两帧，
 * 再向空闲快出口 Hfast 发一帧。
 * 共享 FIFO：Hfast 被队头挡住；每出口 FIFO：Hfast 并发先走。
 */
function buildHeadOfLine(): Project {
  const p = createProject('附-队头阻塞对照');
  const sw = makeSwitch('SW1', 420, 200, 1, {
    portCount: 4,
    bufferCapacity: 32,
    agingMs: 1000,
    queueModel: 'per-port',
  });
  const sender = makeHost('Sender', 100, 360, 1);
  const slow = makeHost('Hslow', 120, 100, 2);
  const fast = makeHost('Hfast', 120, 220, 3);
  [sw, sender, slow, fast].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: sender.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: slow.id, port: 0 }, { deviceId: sw.id, port: 1 }, 1, PROP)); // 慢链路
  addLink(p, makeLink({ deviceId: fast.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/**
 * 三角形场景：三台交换机两两相连，每条链路成本 1。
 * 编号 1 为根；按定义 SW2 与 SW3 都应直连 SW1，SW2–SW3 这条边成为阻塞边。
 * 每台交换机各挂一台主机以便发帧验证。
 */
function buildTriangle(name: string): Project {
  const p = createProject(name);
  const sw1 = makeSwitch('SW1', 320, 120, 1, { portCount: 3, bufferCapacity: 32, agingMs: 100000 });
  const sw2 = makeSwitch('SW2', 620, 120, 2, { portCount: 3, bufferCapacity: 32, agingMs: 100000 });
  const sw3 = makeSwitch('SW3', 470, 400, 3, { portCount: 3, bufferCapacity: 32, agingMs: 100000 });
  const h1 = makeHost('H1', 120, 120, 1);
  const h2 = makeHost('H2', 820, 120, 2);
  const h3 = makeHost('H3', 470, 580, 3);
  [sw1, sw2, sw3, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw1.id, port: 0 }, RATE, PROP, 1));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw2.id, port: 0 }, RATE, PROP, 1));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw3.id, port: 0 }, RATE, PROP, 1));
  // 三角形三条交换机间链路，成本均为 1
  addLink(p, makeLink({ deviceId: sw1.id, port: 1 }, { deviceId: sw2.id, port: 1 }, RATE, PROP, 1));
  addLink(p, makeLink({ deviceId: sw2.id, port: 2 }, { deviceId: sw3.id, port: 2 }, RATE, PROP, 1));
  addLink(p, makeLink({ deviceId: sw3.id, port: 1 }, { deviceId: sw1.id, port: 2 }, RATE, PROP, 1));
  return p;
}

/** 场景 7：三角形无环转发（集中方式）—— 1 为根，2、3 直连 1，2–3 阻塞 */
function buildTriangleCentral(): Project {
  return buildTriangle('无环转发-三角形（集中方式）');
}

/** 场景 8：三角形无环转发（分布方式）—— 交换距离通告逐步收敛 */
function buildTriangleDistributed(): Project {
  return buildTriangle('无环转发-三角形（分布方式）');
}

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'flood',
    title: '① 首次未知洪泛',
    description: 'H1 向 H2 发帧，SW1 不认识目的地址，复制到除入口外所有端口；H2、H3 都收到，同时 SW1 学会 H1 的入口。',
    build: buildFlood,
  },
  {
    id: 'unicast',
    title: '② 学习后单播',
    description: '重复发送 H1→H2：第二帧目的已知，仅转发到 H2 所在端口，H3 不再收到。',
    build: buildUnicast,
  },
  {
    id: 'aging',
    title: '③ 老化再洪泛',
    description: '学习寿命仅 30ms。首帧洪泛并学习；时钟越过老化时刻后学习项到期，再发同目的帧重新洪泛。',
    build: buildAging,
  },
  {
    id: 'move',
    title: '④ 地址换口',
    description: '先让 SW1 在端口 0 学会 H1；把 H1 的线改接到端口 3 后再发帧，学习项被覆盖（move 事件）。',
    build: buildMove,
  },
  {
    id: 'buffer',
    title: '⑤ 缓冲不足整帧丢弃',
    description: 'SW1 总缓冲只有 2 个副本位，广播洪泛需要 3 个副本：装不下，整帧丢弃，不部分入队。',
    build: buildBuffer,
  },
  {
    id: 'loop',
    title: '⑥ 环路与转发预算',
    description: '两台交换机双链路口成环，未知帧反复洪泛；教学转发预算逐跳减 1，预算为 0 即丢弃，网络最终静止。',
    build: buildLoop,
  },
  {
    id: 'hol',
    title: '附 队头阻塞对照',
    description: '慢出口连排两帧后再向空闲出口发一帧：切换共享/每出口 FIFO 模型，对照队头阻塞与并发结果。',
    build: buildHeadOfLine,
  },
  {
    id: 'tree-central',
    title: '⑦ 无环转发·三角形（集中）',
    description:
      '三台交换机成环，编号 1 为根，2、3 各自直连 1，2–3 成为阻塞边。集中控制器收集完整拓扑统一算树并下发，全部确认后统一恢复；可拔线观察 3 改经 2。',
    protocol: 'central',
    build: buildTriangleCentral,
  },
  {
    id: 'tree-dist',
    title: '⑧ 无环转发·三角形（分布）',
    description:
      '同样的三角形，改用带纪元的距离通告：交换机本地逐步收敛，本地协调器收齐稳定结果并与目标树逐条核对后才统一采用。',
    protocol: 'distributed',
    build: buildTriangleDistributed,
  },
];
