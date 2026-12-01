// 端到端冒烟：真实浏览器中驱动 React UI，验证发帧、模拟、日志与 IndexedDB 恢复。
// 运行：npm run smoke（需先启动 vite dev，或脚本内部自行处理）
import { chromium } from 'playwright';

const BASE = process.env.SMOKE_URL || 'http://localhost:8099';
const errors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = await chromium
  .launch({
    headless: true,
    // 允许通过环境变量指定本机自备的 Chromium/headless-shell 可执行文件
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ['--no-sandbox', '--disable-gpu'],
  })
  .then((b) => b.newPage({ baseURL: BASE }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto('/');
await page.waitForFunction(() => window.__lab !== undefined);

const getState = () => page.evaluate(() => window.__lab.getState());
const action = (name, ...args) => page.evaluate(([n, a]) => window.__lab.getState()[n](...a), [name, args]);
const scenarioSelect = () => page.locator('.toolbar select').first();

async function loadScenario(id) {
  await scenarioSelect().selectOption(id);
  await sleep(100);
}
async function selectDevice(id) {
  await action('setSelection', { type: 'device', id });
}
async function sendFromHost(hostId, dst, bytes = 10, budget = 8) {
  await selectDevice(hostId);
  await page.locator('input[name="dst"]').fill(dst);
  await page.locator('input[name="bytes"]').fill(String(bytes));
  await page.locator('input[name="budget"]').fill(String(budget));
  await page.getByRole('button', { name: '发送帧' }).click();
  await sleep(50);
}
async function runIdle() {
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(200);
}
const host = (s, name) => s.project.devices.find((d) => d.kind === 'host' && d.name === name);
const sw = (s, name) => s.project.devices.find((d) => d.kind === 'switch' && d.name === name);
const kinds = (s) => s.project.logs.map((l) => l.kind);
const recv = (s, id) => s.project.hostRuntime[id].received.length;

// ---------- 场景① 首次未知洪泛（走 UI 发帧表单） ----------
await loadScenario('flood');
let s = await getState();
const h1 = host(s, 'H1'), h2 = host(s, 'H2'), h3 = host(s, 'H3');
await sendFromHost(h1.id, h2.mac);
// 单步几次，确认 SVG 在途帧出现
await page.getByRole('button', { name: /单步/ }).click();
await sleep(80);
const inflightCount = await page.locator('.inflight').count();
if (!(inflightCount >= 1)) throw new Error('单步后画布未出现 SVG 在途帧');
await runIdle();
s = await getState();
if (recv(s, h2.id) !== 1 || recv(s, h3.id) !== 1) throw new Error('场景①：洪泛交付数量不对');
if (!kinds(s).includes('flood') || !kinds(s).includes('learn')) throw new Error('场景①：缺少 flood/learn 日志');
if (s.project.switchRuntime[sw(s, 'SW1').id].table.length !== 1) throw new Error('场景①：学习表应为 1 项');
if (await page.locator('.log-row').count() < 3) throw new Error('场景①：日志表未渲染实际事件');

// ---------- 场景② 学习后单播 ----------
await sendFromHost(h2.id, h1.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('unicast')) throw new Error('场景②：缺少 unicast 日志');
if (recv(s, h3.id) !== 1) throw new Error('场景②：单播不应再送达 H3');

// ---------- 场景③ 老化再洪泛 ----------
await loadScenario('aging');
s = await getState();
const a1 = host(s, 'H1'), a2 = host(s, 'H2'), a3 = host(s, 'H3');
const swA = sw(s, 'SW1');
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (s.project.switchRuntime[swA.id].table.length !== 1) throw new Error('场景③：首帧后应有学习项');
await action('runUntil', s.project.now + 30);
s = await getState();
if (!kinds(s).includes('age')) throw new Error('场景③：缺少老化事件');
if (s.project.switchRuntime[swA.id].table.length !== 0) throw new Error('场景③：老化后学习表应清空');
await selectDevice(a1.id);
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (kinds(s).filter((k) => k === 'flood').length !== 2) throw new Error('场景③：老化后应再次洪泛');
if (recv(s, a3.id) !== 2) throw new Error('场景③：H3 应收到两次洪泛');

// ---------- 场景④ 地址换口 ----------
await loadScenario('move');
s = await getState();
const m1 = host(s, 'H1'), m2 = host(s, 'H2'), swM = sw(s, 'SW1');
await sendFromHost(m1.id, m2.mac);
await runIdle();
const oldLink = s.project.links.find((l) => l.a.deviceId === m1.id || l.b.deviceId === m1.id);
await action('toggleLinkConnected', oldLink.id);
await action('removeLinkById', oldLink.id);
await action('clickPort', m1.id, 0);
await action('clickPort', swM.id, 3);
await sendFromHost(m1.id, m2.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('move')) throw new Error('场景④：缺少地址移动事件');
const entry = s.project.switchRuntime[swM.id].table.find((e) => e.mac === m1.mac);
if (entry.port !== 3) throw new Error('场景④：学习项应覆盖到端口 3');

// ---------- 场景⑤ 缓冲不足 ----------
await loadScenario('buffer');
s = await getState();
const b1 = host(s, 'H1');
await sendFromHost(b1.id, 'ff:ff:ff:ff:ff:ff');
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-buffer')) throw new Error('场景⑤：缺少缓冲不足整帧丢弃');
if (s.project.switchRuntime[sw(s, 'SW1').id].bufferUsed !== 0) throw new Error('场景⑤：丢弃后缓冲应归零');

// ---------- 场景⑥ 环路预算停止 ----------
await loadScenario('loop');
s = await getState();
const l1 = host(s, 'H1');
await sendFromHost(l1.id, '02:00:00:00:00:99', 10, 5);
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-budget')) throw new Error('场景⑥：缺少预算耗尽丢弃');
const idle = await page.evaluate(() => {
  const st = window.__lab.getState();
  return st.project.inFlight.length === 0 &&
    Object.values(st.project.switchRuntime).every((rt) =>
      rt.sharedQueue.length === 0 && rt.portQueues.every((q) => q.length === 0) &&
      rt.transmitting.every((t) => t === null));
});
if (!idle) throw new Error('场景⑥：环路未在预算耗尽后静止');

// ---------- 队头阻塞对照（经 store 切换两种队列模型） ----------
async function holExperiment(model) {
  await loadScenario('hol');
  s = await getState();
  const swH = sw(s, 'SW1');
  await action('updateSwitch', swH.id, { queueModel: model });
  const sender = host(s, 'Sender'), slow = host(s, 'Hslow'), fast = host(s, 'Hfast');
  await action('sendFrame', slow.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', fast.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, fast.mac, 100, 8);
  await action('runIdle');
  s = await getState();
  const at = (name) => s.project.hostRuntime[host(s, name).id].received.filter((r) => r.frame.payloadBytes === 100)[0].at;
  return { fast: at('Hfast'), slow: at('Hslow') };
}
const perPort = await holExperiment('per-port');
if (!(perPort.fast < perPort.slow)) throw new Error('队头阻塞：每出口 FIFO 应让快出口先走');
const shared = await holExperiment('shared');
if (!(shared.fast > shared.slow)) throw new Error('队头阻塞：共享 FIFO 应挡住快出口');

// ---------- 拔线：在途帧丢弃、重插不复活 ----------
await loadScenario('flood');
s = await getState();
const f1 = host(s, 'H1'), f2 = host(s, 'H2');
await selectDevice(f1.id);
await sendFromHost(f1.id, f2.mac, 100, 8);
const link = s.project.links.find((l) => l.a.deviceId === f1.id || l.b.deviceId === f1.id);
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：在途帧应被丢弃');
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：重插不应复活旧帧');

// ---------- 无环转发：三角形集中方式 + 分布方式 ----------
async function convergeAndCheckTree(mode) {
  await loadScenario(mode === 'central' ? 'tree-central' : 'tree-dist');
  s = await getState();
  const c0 = s.project.coordinator;
  if (!c0.enabled) throw new Error(`无环转发(${mode})：载入场景后应已启用协议`);
  if (!c0.paused) throw new Error(`无环转发(${mode})：拓扑变化后应立即暂停数据转发`);
  // 暂停期间不允许发新数据
  const sw1 = sw(s, 'SW1');
  const h1 = host(s, 'H1');
  const blocked = await page.evaluate((id) => {
    const r = window.__lab.getState().sendFrame(id, '02:00:00:00:00:99', 10, 8);
    return r; // null 表示被拒绝
  }, h1.id);
  if (blocked !== null) throw new Error(`无环转发(${mode})：暂停期间新数据应被拒绝`);
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(300);
  s = await getState();
  const c = s.project.coordinator;
  if (c.paused) throw new Error(`无环转发(${mode})：跑到静止后屏障仍未完成`);
  if (!c.active) throw new Error(`无环转发(${mode})：缺少已采用的数据树`);
  const roles = Object.values(c.active.roles);
  const byBridge = (b) => roles.find((r) => r.bridgeId === b);
  if (byBridge(1).parent !== null) throw new Error(`无环转发(${mode})：编号 1 应为根`);
  if (byBridge(2).parent?.parentId !== sw1.id) throw new Error(`无环转发(${mode})：2 应直连 1`);
  if (byBridge(3).parent?.parentId !== sw1.id) throw new Error(`无环转发(${mode})：3 应直连 1`);
  if (c.active.edges.length !== 2) throw new Error(`无环转发(${mode})：三角形应有 2 条树边`);
  if (!(c.ctrlSent > 0) || !(c.ctrlDelivered > 0)) throw new Error(`无环转发(${mode})：缺少控制消息收发`);
  if (!(c.totalPauseMs > 0)) throw new Error(`无环转发(${mode})：缺少暂停时长记录`);
  const kindsNow = kinds(s);
  if (!kindsNow.includes('tree-adopt') || !kindsNow.includes('resume')) throw new Error(`无环转发(${mode})：缺少采用/恢复日志`);

  // 数据只走树边：H1→H3 到达，且阻塞边（SW2–SW3）不承载该数据
  const h3 = host(s, 'H3');
  const sw3 = sw(s, 'SW3');
  await selectDevice(h1.id);
  await page.locator('input[name="dst"]').fill(h3.mac);
  await page.locator('input[name="bytes"]').fill('10');
  await page.locator('input[name="budget"]').fill('8');
  await page.getByRole('button', { name: '发送帧' }).click();
  await sleep(50);
  await runIdle();
  s = await getState();
  if (s.project.hostRuntime[h3.id].received.length < 1) throw new Error(`无环转发(${mode})：H1→H3 未送达`);
  if (!(s.project.switchRuntime[sw3.id].table.length >= 1)) throw new Error(`无环转发(${mode})：SW3 未在树边学习`);

  // 拔 1–3 线 → 新纪元，暂停；收敛后 3 改经 2
  const l13 = s.project.links.find((l) => {
    const a = s.project.devices.find((d) => d.id === l.a.deviceId);
    const b = s.project.devices.find((d) => d.id === l.b.deviceId);
    return a?.name === 'SW1' && b?.name === 'SW3' || a?.name === 'SW3' && b?.name === 'SW1';
  });
  const epochBefore = s.project.coordinator.epoch;
  await action('toggleLinkConnected', l13.id);
  s = await getState();
  if (s.project.coordinator.epoch !== epochBefore + 1) throw new Error(`无环转发(${mode})：拔线应进入新纪元`);
  if (!s.project.coordinator.paused) throw new Error(`无环转发(${mode})：拔线后应暂停`);
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(300);
  s = await getState();
  const sw2 = sw(s, 'SW2');
  const role3 = Object.values(s.project.coordinator.active.roles).find((r) => r.bridgeId === 3);
  if (role3.parent?.parentId !== sw2.id) throw new Error(`无环转发(${mode})：拔 1–3 后 3 应改经 2`);

  // 分区：再断 1–2，{2,3} 分量以 2 为根
  const l12 = s.project.links.find((l) => {
    const a = s.project.devices.find((d) => d.id === l.a.deviceId);
    const b = s.project.devices.find((d) => d.id === l.b.deviceId);
    return a?.name === 'SW1' && b?.name === 'SW2' || a?.name === 'SW2' && b?.name === 'SW1';
  });
  await action('toggleLinkConnected', l12.id);
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(300);
  s = await getState();
  const r2 = Object.values(s.project.coordinator.active.roles).find((r) => r.bridgeId === 2);
  const r3 = Object.values(s.project.coordinator.active.roles).find((r) => r.bridgeId === 3);
  if (r2.parent !== null) throw new Error(`无环转发(${mode})：分区后 2 应成为其分量根`);
  if (r3.parent?.parentId !== sw2.id) throw new Error(`无环转发(${mode})：分区后 3 应以 2 为父`);
  if (r2.componentRoot !== 2 || r3.componentRoot !== 2) throw new Error(`无环转发(${mode})：分区后分量根应为 2`);
}
await convergeAndCheckTree('central');
await convergeAndCheckTree('distributed');

// ---------- 无环转发：UI 并排面板渲染 ----------
await loadScenario('tree-central');
await sleep(150);
// 启用协议时面板会自动展开；若未展开则点按钮展开
if ((await page.locator('.tree-panel').count()) === 0) {
  await page.getByRole('button', { name: /树状态面板/ }).click();
  await sleep(150);
}
if ((await page.locator('.tree-panel .tree-col').count()) !== 3) throw new Error('无环转发：应并排展示三列');
await page.getByRole('button', { name: /跑到静止/ }).click();
await sleep(300);
if ((await page.locator('.tree-view-active').count()) < 1) throw new Error('无环转发：面板未展示当前数据树');
if ((await page.locator('.tree-view-proposed').count()) < 1) throw new Error('无环转发：面板未展示待采用树');
if ((await page.locator('.ctrl-log-row').count()) < 1) throw new Error('无环转发：未记录控制消息');
if ((await page.locator('.tree-meta').innerText()).includes('累计暂停') === false) throw new Error('无环转发：未显示暂停时长');

// ---------- 无环转发：暂停中刷新恢复不提前解除屏障 ----------
await loadScenario('tree-dist');
await action('setProtocol', { ctrlDelayMs: 15 });
s = await getState();
await page.getByRole('button', { name: /单步/ }).click();
await sleep(100);
s = await getState();
if (!s.project.coordinator.paused) throw new Error('无环转发：单步后应仍处于暂停');
await sleep(700); // 等待自动保存写入
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
s = await getState();
if (!s.project.coordinator.enabled) throw new Error('无环转发：刷新后协议应仍启用');
if (!s.project.coordinator.paused) throw new Error('无环转发：恢复后不得提前解除屏障');
const stillBlocked = await page.evaluate((id) => window.__lab.getState().sendFrame(id, '02:00:00:00:00:99', 10, 8), host(s, 'H1').id);
if (stillBlocked !== null) throw new Error('无环转发：恢复后屏障未完成前仍应拒绝新数据');
await page.getByRole('button', { name: /跑到静止/ }).click();
await sleep(400);
s = await getState();
if (s.project.coordinator.paused) throw new Error('无环转发：恢复后继续收敛应能完成屏障');
if (!s.project.coordinator.active) throw new Error('无环转发：恢复后应能采用数据树');

// ---------- IndexedDB 工程恢复 ----------
await loadScenario('flood');
s = await getState();
await sendFromHost(host(s, 'H1').id, host(s, 'H2').mac);
await runIdle();
await sleep(600); // 等待自动写入 IndexedDB
const before = await getState();
const snapshot = { now: before.project.now, logs: before.project.logs.length, seq: before.project.nextEventSeq };
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
const after = await getState();
if (after.project.now !== snapshot.now || after.project.logs.length !== snapshot.logs || after.project.nextEventSeq !== snapshot.seq) {
  throw new Error('IndexedDB 恢复后时钟/日志/事件序号不一致');
}

if (errors.length) throw new Error('浏览器控制台错误：\n' + errors.join('\n'));
console.log('SMOKE OK：六基础场景 + 队头阻塞 + 拔线 + IndexedDB 恢复 + 无环转发(集中/分布/并排面板/暂停恢复) 全部通过，无控制台错误');
await page.context().browser().close();
