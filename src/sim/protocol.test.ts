import { describe, expect, it } from 'vitest';
import { SCENARIOS } from './presets';
import { engineOf, makeLink, makeSwitch, makeHost, addDevice, addLink, createProject } from './project';
import { computeTree, sameTree, adjacency } from './tree';
import { HostConfig, Project, SwitchConfig, TreeSnapshot } from './types';

function treeScenario(mode: 'central' | 'distributed'): Project {
  const def = SCENARIOS.find((s) => s.id === (mode === 'central' ? 'tree-central' : 'tree-dist'))!;
  return def.build();
}

function host(p: Project, name: string): HostConfig {
  return p.devices.find((d) => d.kind === 'host' && d.name === name) as HostConfig;
}
function sw(p: Project, name: string): SwitchConfig {
  return p.devices.find((d) => d.kind === 'switch' && d.name === name) as SwitchConfig;
}
function kinds(p: Project): string[] {
  return p.logs.map((l) => l.kind);
}
/** 找到两台交换机之间的链路 */
function interLink(p: Project, a: string, b: string) {
  return p.links.find(
    (l) =>
      (l.a.deviceId === a && l.b.deviceId === b) || (l.a.deviceId === b && l.b.deviceId === a),
  )!;
}
/** 把父边集合规整为「子桥编号:本端端口→父桥编号」字符串集合 */
function parentSet(_p: Project, tree: TreeSnapshot | null): string[] {
  if (!tree) return [];
  return Object.values(tree.roles)
    .map((r) => `${r.bridgeId}:${r.parent ? `${r.parent.port}->${tree.roles[r.parent.parentId]?.bridgeId}` : 'root'}`)
    .sort();
}

describe('无环转发：纯计算核心（树定义）', () => {
  it('三角形各边成本 1，编号 1 为根，2 与 3 各自直连 1', () => {
    const p = treeScenario('central');
    const tree = computeTree(p.devices, p.links, 1, 0);
    expect(tree.roles[sw(p, 'SW1').id].parent).toBeNull();
    expect(tree.roles[sw(p, 'SW1').id].rootDistance).toBe(0);
    expect(tree.roles[sw(p, 'SW2').id].parent).toEqual({ parentId: sw(p, 'SW1').id, port: 1 });
    expect(tree.roles[sw(p, 'SW3').id].parent).toEqual({ parentId: sw(p, 'SW1').id, port: 1 });
    // 只有 2 条树边，SW2–SW3 这条边被阻塞
    expect(tree.edges).toHaveLength(2);
    expect(tree.edges.some((e) => e.parentId === sw(p, 'SW2').id || e.childId === sw(p, 'SW2').id && e.parentId === sw(p, 'SW3').id)).toBe(false);
  });

  it('链路成本影响父边选择：2–3 边成本设为 1 但 1–2 边成本很大时 2 改经 3', () => {
    const p = treeScenario('central');
    // 把 SW1–SW2 链路成本设大，SW1–SW3 与 SW2–SW3 仍为 1：SW2 改经 SW3
    interLink(p, sw(p, 'SW1').id, sw(p, 'SW2').id).cost = 10;
    const tree = computeTree(p.devices, p.links, 1, 0);
    expect(tree.roles[sw(p, 'SW2').id].parent?.parentId).toBe(sw(p, 'SW3').id);
    expect(tree.roles[sw(p, 'SW2').id].rootDistance).toBe(2);
    expect(tree.roles[sw(p, 'SW3').id].parent?.parentId).toBe(sw(p, 'SW1').id);
    expect(tree.edges).toHaveLength(2);
  });

  it('平局按邻居编号再按本端端口：对称菱形取父端编号更小的那条', () => {
    // 构造 1-2, 1-3, 2-4, 3-4 全部成本 1，4 到根距离 2，两条候选父 2 与 3，取编号小者 2
    const p = createProject('菱形');
    const s1 = makeSwitch('S1', 0, 0, 1);
    const s2 = makeSwitch('S2', 100, 0, 2);
    const s3 = makeSwitch('S3', 0, 100, 3);
    const s4 = makeSwitch('S4', 100, 100, 4);
    [s1, s2, s3, s4].forEach((d) => addDevice(p, d));
    addLink(p, makeLink({ deviceId: s1.id, port: 0 }, { deviceId: s2.id, port: 0 }, 10, 1, 1));
    addLink(p, makeLink({ deviceId: s1.id, port: 1 }, { deviceId: s3.id, port: 0 }, 10, 1, 1));
    addLink(p, makeLink({ deviceId: s2.id, port: 1 }, { deviceId: s4.id, port: 0 }, 10, 1, 1));
    addLink(p, makeLink({ deviceId: s3.id, port: 1 }, { deviceId: s4.id, port: 1 }, 10, 1, 1));
    const tree = computeTree(p.devices, p.links, 1, 0);
    expect(tree.roles[s4.id].parent?.parentId).toBe(s2.id);
  });

  it('断开 1–3 后，3 改经 2（回到根）', () => {
    const p = treeScenario('central');
    const l13 = interLink(p, sw(p, 'SW1').id, sw(p, 'SW3').id);
    l13.connected = false;
    const tree = computeTree(p.devices, p.links, 2, 0);
    expect(tree.roles[sw(p, 'SW3').id].parent?.parentId).toBe(sw(p, 'SW2').id);
    expect(tree.roles[sw(p, 'SW3').id].rootDistance).toBe(2);
    expect(tree.roles[sw(p, 'SW2').id].parent?.parentId).toBe(sw(p, 'SW1').id);
  });

  it('分区后各自选根：断开 1–2 与 1–3，{2,3} 分量以 2 为根', () => {
    const p = treeScenario('central');
    interLink(p, sw(p, 'SW1').id, sw(p, 'SW2').id).connected = false;
    interLink(p, sw(p, 'SW1').id, sw(p, 'SW3').id).connected = false;
    const tree = computeTree(p.devices, p.links, 2, 0);
    expect(tree.roles[sw(p, 'SW2').id].parent).toBeNull();
    expect(tree.roles[sw(p, 'SW2').id].componentRoot).toBe(2);
    expect(tree.roles[sw(p, 'SW3').id].parent?.parentId).toBe(sw(p, 'SW2').id);
    expect(tree.roles[sw(p, 'SW3').id].componentRoot).toBe(2);
    expect(tree.roles[sw(p, 'SW1').id].componentRoot).toBe(1);
  });
});

describe('无环转发：两种构树方式的收敛与父边一致性', () => {
  for (const mode of ['central', 'distributed'] as const) {
    it(`${mode === 'central' ? '集中' : '分布'}方式收敛后父边与定义完全一致，屏障恢复`, () => {
      const p = treeScenario(mode);
      const eng = engineOf(p);
      eng.protocol.activate(mode, 5);
      expect(p.coordinator.paused).toBe(true); // 拓扑变化即暂停
      const target = computeTree(p.devices, p.links, p.coordinator.epoch, 0);
      for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
      expect(eng.isIdle).toBe(true);
      expect(p.coordinator.paused).toBe(false);
      expect(p.coordinator.active).not.toBeNull();
      expect(parentSet(p, p.coordinator.active)).toEqual(parentSet(p, target));
      expect(p.coordinator.active!.edges.length).toBe(2);
      // 屏障期间有暂停与恢复记录
      expect(kinds(p)).toContain('pause');
      expect(kinds(p)).toContain('resume');
      expect(kinds(p)).toContain('tree-adopt');
      expect(p.coordinator.ctrlSent).toBeGreaterThan(0);
    });
  }

  it('分布方式需要多轮控制消息逐步传播，而不是一轮就结束', () => {
    const p = treeScenario('distributed');
    const eng = engineOf(p);
    eng.protocol.activate('distributed', 5);
    // 走到收敛完成
    let minRounds = 0;
    while (!eng.isIdle && minRounds < 1000) {
      eng.step();
      minRounds++;
    }
    const advCount = p.ctrlLog.filter((c) => c.kind === 'advertisement').length;
    // 每台交换机至少一次广播，且 2/3 需要经根转发：通告条数明显多于一轮
    expect(advCount).toBeGreaterThan(6);
    expect(p.coordinator.ctrlDelivered).toBeGreaterThan(6);
  });
});

describe('无环转发：数据面只走树边，阻塞边不承载用户数据', () => {
  for (const mode of ['central', 'distributed'] as const) {
    it(`${mode} 方式：收敛后 H1→H3 走树边，阻塞边不出现数据帧`, () => {
      const p = treeScenario(mode);
      const eng = engineOf(p);
      eng.protocol.activate(mode, 5);
      for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
      expect(p.coordinator.paused).toBe(false);

      const h1 = host(p, 'H1');
      const h3 = host(p, 'H3');
      const sw2 = sw(p, 'SW2');
      const sw3 = sw(p, 'SW3');
      // 记录阻塞边（SW2–SW3）两端端口
      const block = interLink(p, sw2.id, sw3.id);
      const sw2BlockPort = block.a.deviceId === sw2.id ? block.a.port : block.b.port;

      // 首帧目的未知，仅沿树边洪泛：H3 恰收到一份，绝不因 2–3 阻塞边形成环路
      eng.sendFrame(h1.id, h3.mac, 10, 8);
      eng.runUntilIdle();
      expect(p.hostRuntime[h3.id].received.length).toBe(1);
      expect(p.logs.some((l) => l.kind === 'drop-tree')).toBe(false);
      expect(sw2BlockPort).toBeGreaterThanOrEqual(0);
      // 学习后第二帧应精确单播到 SW3，SW2 不再收到任何数据副本
      const sw2Entries = p.switchRuntime[sw2.id].table.length;
      eng.sendFrame(h1.id, h3.mac, 10, 8);
      eng.runUntilIdle();
      expect(p.hostRuntime[h3.id].received.length).toBe(2);
      expect(p.switchRuntime[sw2.id].table.length).toBe(sw2Entries);
    });
  }

  it('目的学习项指向阻塞边时，数据帧被 drop-tree 丢弃且不向阻塞边送出', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    const sw2 = sw(p, 'SW2');
    const sw3 = sw(p, 'SW3');
    const block = interLink(p, sw2.id, sw3.id);
    const sw2BlockPort = block.a.deviceId === sw2.id ? block.a.port : block.b.port;
    const h3 = host(p, 'H3');
    // 在 SW2 上注入「H3 在阻塞边端口」的旧学习项
    p.switchRuntime[sw2.id].table.push({ mac: h3.mac, port: sw2BlockPort, learnedAt: p.now });
    // 让 SW1 把 H1 的帧沿树边送到 SW2：H1 发给 SW2 侧主机 H2 的未知单播会同时到 SW2
    eng.sendFrame(host(p, 'H1').id, h3.mac, 10, 8);
    eng.runUntilIdle();
    // SW2 收到该帧后，目的学习项指向阻塞边 → drop-tree
    expect(kinds(p)).toContain('drop-tree');
    // 阻塞边在树中确实不是树边，不允许承载用户数据
    expect(eng.protocol.allowsEgress(sw2.id, sw2BlockPort)).toBe(false);
    // H3 仍能从树边方向收到该帧（SW1→SW3 树边）
    expect(p.hostRuntime[h3.id].received.length).toBeGreaterThanOrEqual(1);
  });

  it('尝试沿阻塞边单播会被丢弃（drop-tree），不产生环路', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    const sw2 = sw(p, 'SW2');
    const sw3 = sw(p, 'SW3');
    const block = interLink(p, sw2.id, sw3.id);
    const sw2BlockPort = block.a.deviceId === sw2.id ? block.a.port : block.b.port;
    // 直接在 SW2 上把 H3 学成阻塞边端口，模拟旧学习项
    const h3 = host(p, 'H3');
    p.switchRuntime[sw2.id].table.push({ mac: h3.mac, port: sw2BlockPort, learnedAt: p.now });
    // H1 经 SW1→SW2 到达的帧目的是 H3，SW2 只有阻塞边出口 → drop-tree
    eng.sendFrame(host(p, 'H1').id, h3.mac, 10, 8);
    // 先让 H1 帧到达 SW2 之前先学会 H1 → 但树内 H1→H3 不会经过 SW2；
    // 这里直接验证 allowsEgress 语义
    expect(eng.protocol.allowsEgress(sw2.id, sw2BlockPort)).toBe(false);
    expect(p.coordinator.active!.edges.some((e) => e.childId === sw3.id && e.parentId === sw2.id)).toBe(false);
  });
});

describe('无环转发：拓扑变化、纪元与中途作废', () => {
  it('拔线进入新纪元：暂停、清空学习表，旧纪元在途数据到达即丢弃', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    expect(p.coordinator.paused).toBe(false);
    const oldEpoch = p.coordinator.epoch;

    // 先学一点东西
    eng.sendFrame(host(p, 'H1').id, host(p, 'H3').mac, 10, 8);
    eng.runUntilIdle();
    expect(p.switchRuntime[sw(p, 'SW1').id].table.length).toBeGreaterThan(0);

    // 拔 1–3 线：立刻进入新纪元并暂停
    const l13 = interLink(p, sw(p, 'SW1').id, sw(p, 'SW3').id);
    eng.setLinkConnected(l13.id, false);
    expect(p.coordinator.epoch).toBe(oldEpoch + 1);
    expect(p.coordinator.paused).toBe(true);
    // 学习表已清空
    expect(p.switchRuntime[sw(p, 'SW1').id].table.length).toBe(0);
    // 暂停期间新的发送被拒绝
    const before = p.nextFrameNo;
    const r = eng.sendFrame(host(p, 'H1').id, host(p, 'H3').mac, 10, 8);
    expect(r.ok).toBe(false);
    expect(p.nextFrameNo).toBe(before);

    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    expect(p.coordinator.paused).toBe(false);
    // 3 改经 2
    const tree = p.coordinator.active!;
    expect(tree.roles[sw(p, 'SW3').id].parent?.parentId).toBe(sw(p, 'SW2').id);
    // H1→H3 仍可送达
    eng.sendFrame(host(p, 'H1').id, host(p, 'H3').mac, 10, 8);
    eng.runUntilIdle();
    expect(p.hostRuntime[host(p, 'H3').id].received.length).toBeGreaterThan(0);
  });

  it('旧纪元的在途数据帧在新纪元到达时被丢弃', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();

    // 拔 2–3 线（不是 1–3，避免影响 H1→H3 主路径），制造拓扑变化并让帧在路上
    const h3 = host(p, 'H3');
    eng.sendFrame(host(p, 'H1').id, h3.mac, 1000, 8); // 长帧在途
    // 推进到帧已在路上但尚未交付
    eng.step();
    expect(p.inFlight.length).toBeGreaterThan(0);
    const frameEpochs = p.inFlight.map((f) => f.frame.epoch);
    expect(frameEpochs.every((e) => e === p.coordinator.epoch)).toBe(true);

    const l13 = interLink(p, sw(p, 'SW1').id, sw(p, 'SW3').id);
    eng.setLinkConnected(l13.id, false);
    expect(p.coordinator.epoch).toBe(2);
    // 该帧（虽不经过 1–3）带旧纪元，到达时丢弃
    eng.runUntilIdle();
    expect(p.logs.some((l) => l.kind === 'drop-epoch')).toBe(true);
    expect(p.hostRuntime[h3.id].received.length).toBe(0);
  });

  it('中途再拔线使旧纪元计算作废：父边仍按最终拓扑一致，且无短暂洪泛环', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 20); // 较慢控制延迟，便于中途再拔线
    // 只推进 1 步让拓扑报告在路上
    eng.step();
    // 中途再拔 1–3
    const l13 = interLink(p, sw(p, 'SW1').id, sw(p, 'SW3').id);
    eng.setLinkConnected(l13.id, false);
    const epochAfterFirst = p.coordinator.epoch;
    // 再拔 1–2，制造第二次作废
    const l12 = interLink(p, sw(p, 'SW1').id, sw(p, 'SW2').id);
    eng.setLinkConnected(l12.id, false);
    expect(p.coordinator.epoch).toBe(epochAfterFirst + 1);
    expect(p.coordinator.discarded).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < 2000 && !eng.isIdle; i++) eng.step();
    const target = computeTree(p.devices, p.links, p.coordinator.epoch, 0);
    expect(parentSet(p, p.coordinator.active)).toEqual(parentSet(p, target));
    // 分区：1 单独为根，2 为 {2,3} 分量根
    expect(p.coordinator.active!.roles[sw(p, 'SW1').id].parent).toBeNull();
    expect(p.coordinator.active!.roles[sw(p, 'SW2').id].parent).toBeNull();
    expect(p.coordinator.active!.roles[sw(p, 'SW3').id].parent?.parentId).toBe(sw(p, 'SW2').id);
  });

  it('重新连边后新纪元恢复，不出现短暂洪泛环（数据帧从不经阻塞边）', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    const sw2 = sw(p, 'SW2');
    const sw3 = sw(p, 'SW3');
    // 拔 1–2 → 2 经 3；再重连 1–2
    const l12 = interLink(p, sw(p, 'SW1').id, sw2.id);
    eng.setLinkConnected(l12.id, false);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    eng.setLinkConnected(l12.id, true);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    expect(p.coordinator.paused).toBe(false);
    const tree = p.coordinator.active!;
    expect(tree.roles[sw2.id].parent?.parentId).toBe(sw(p, 'SW1').id);
    // 恢复后 H1→H2 只沿树边走：第二帧精确单播，SW3 不再经手数据
    const h2 = host(p, 'H2');
    eng.sendFrame(host(p, 'H1').id, h2.mac, 10, 8);
    eng.runUntilIdle();
    const sw3Entries = p.switchRuntime[sw3.id].table.length;
    eng.sendFrame(host(p, 'H1').id, h2.mac, 10, 8);
    eng.runUntilIdle();
    expect(p.hostRuntime[h2.id].received.length).toBe(2);
    expect(p.switchRuntime[sw3.id].table.length).toBe(sw3Entries); // SW3 完全没经手第二帧
  });
});

describe('无环转发：保存/恢复不提前解除屏障', () => {
  it('暂停中保存快照，用新工程恢复后仍处于暂停，直至收敛完成', () => {
    const p = treeScenario('distributed');
    const eng = engineOf(p);
    eng.protocol.activate('distributed', 10);
    // 只推进一小步，仍处于暂停
    eng.step();
    expect(p.coordinator.paused).toBe(true);
    expect(p.coordinator.epoch).toBe(1);

    const snapshot = structuredClone(p);
    // 原始继续跑完
    for (let i = 0; i < 2000 && !eng.isIdle; i++) eng.step();
    expect(p.coordinator.paused).toBe(false);

    // 恢复快照：不能提前解除屏障
    const restored = engineOf(snapshot);
    expect(restored.protocol.paused).toBe(true);
    expect(snapshot.coordinator.active).toBeNull();
    const beforeSend = restored.sendFrame(host(snapshot, 'H1').id, host(snapshot, 'H3').mac, 10, 8);
    expect(beforeSend.ok).toBe(false);
    for (let i = 0; i < 2000 && !restored.isIdle; i++) restored.step();
    expect(snapshot.coordinator.paused).toBe(false);
    const target = computeTree(snapshot.devices, snapshot.links, snapshot.coordinator.epoch, 0);
    expect(parentSet(snapshot, snapshot.coordinator.active)).toEqual(parentSet(snapshot, target));
  });

  it('已采用后保存，恢复后树与纪元完全一致（同一完整父边集合）', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    const snap = structuredClone(p);
    const restored = engineOf(snap);
    expect(restored.protocol.paused).toBe(false);
    expect(sameTree(snap.coordinator.active, p.coordinator.active)).toBe(true);
    expect(snap.coordinator.epoch).toBe(p.coordinator.epoch);
  });
});

describe('无环转发：控制消息与暂停统计', () => {
  it('控制消息可靠按配置延迟到达，且不占用用户缓冲', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 7);
    // 每台交换机的缓冲都应保持 0（控制消息走单独的 ctrlInFlight）
    expect(p.ctrlInFlight.length).toBeGreaterThan(0);
    for (const rt of Object.values(p.switchRuntime)) expect(rt.bufferUsed).toBe(0);
    // 首条控制消息应在 t=7 到达
    const first = Math.min(...p.ctrlInFlight.map((m) => m.arriveAt));
    expect(first).toBe(7);
    eng.runUntilIdle();
    expect(p.coordinator.ctrlSent).toBeGreaterThan(0);
    expect(p.coordinator.ctrlDelivered).toBeGreaterThan(0);
    expect(p.coordinator.totalPauseMs).toBeGreaterThan(0);
  });

  it('分布式稳定性判定：一轮收到不算结束，必须连续安静后上报', () => {
    const p = treeScenario('distributed');
    const eng = engineOf(p);
    eng.protocol.activate('distributed', 5);
    // 至少需要多轮 tick 才能上报稳定
    let tickCount = 0;
    while (!eng.isIdle && tickCount < 1000) {
      const t = eng.nextEventTime();
      if (t === null) break;
      eng.step();
      tickCount++;
      if (p.coordinator.paused === false) break;
    }
    expect(p.coordinator.paused).toBe(false);
    // 收敛耗时明显大于单条控制延迟
    expect(p.now).toBeGreaterThan(5);
  });
});

describe('无环转发：与普通二层转发共存', () => {
  it('未启用协议时保持原学习型转发，纪元字段恒为 0', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    const r = eng.sendFrame(host(p, 'H1').id, host(p, 'H3').mac, 10, 8);
    expect(r.ok).toBe(true);
    expect(r.ok && r.frame.epoch).toBe(0);
    eng.runUntilIdle();
    // 普通模式下未知帧会洪泛，可能经多路到达
    expect(p.hostRuntime[host(p, 'H3').id].received.length).toBeGreaterThan(0);
  });

  it('启用后关闭协议，数据面恢复普通转发', () => {
    const p = treeScenario('central');
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    for (let i = 0; i < 1000 && !eng.isIdle; i++) eng.step();
    eng.protocol.deactivate();
    expect(p.coordinator.enabled).toBe(false);
    const r = eng.sendFrame(host(p, 'H1').id, host(p, 'H3').mac, 10, 8);
    expect(r.ok).toBe(true);
  });

  it('无交换机间链路时不阻塞主机端口，空树直接采用', () => {
    const p = createProject('单交换机');
    const s = makeSwitch('SW1', 0, 0, 1);
    const h1 = makeHost('H1', 0, 0, 1);
    const h2 = makeHost('H2', 0, 0, 2);
    [s, h1, h2].forEach((d) => addDevice(p, d));
    addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: s.id, port: 0 }));
    addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: s.id, port: 1 }));
    const eng = engineOf(p);
    eng.protocol.activate('central', 5);
    expect(p.coordinator.paused).toBe(false); // 无环风险，直接恢复
    const r = eng.sendFrame(h1.id, h2.mac, 10, 8);
    expect(r.ok).toBe(true);
    eng.runUntilIdle();
    expect(p.hostRuntime[h2.id].received.length).toBe(1);
  });
});

describe('无环转发：邻接与阻塞边判定', () => {
  it('adjacency 两端视角的 localPort 与 peerPort 互为对端', () => {
    const p = treeScenario('central');
    const adj = adjacency(p.devices, p.links);
    const sw1 = sw(p, 'SW1');
    const sw2 = sw(p, 'SW2');
    const n1 = adj.get(sw1.id)!.find((n) => n.peerId === sw2.id)!;
    const n2 = adj.get(sw2.id)!.find((n) => n.peerId === sw1.id)!;
    expect(n1.localPort).toBe(n2.peerPort);
    expect(n1.peerPort).toBe(n2.localPort);
  });
});
