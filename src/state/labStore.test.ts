import { describe, expect, it, beforeEach } from 'vitest';
import { useLab } from './labStore';
import { computeTree } from '../sim/tree';

/** 直接驱动 store（与界面相同的入口），验证无环转发在 UI 层的接线正确 */
describe('labStore：无环转发 UI 接线', () => {
  beforeEach(() => {
    // 每个用例重置到一个已知场景
    useLab.getState().loadScenario('tree-central');
  });

  it('载入三角形式场景即启用协议并进入屏障暂停', () => {
    const s = useLab.getState();
    const c = s.project.coordinator;
    expect(c.enabled).toBe(true);
    expect(c.mode).toBe('central');
    expect(c.paused).toBe(true);
    expect(c.epoch).toBe(1);
    // 暂停期间发帧被拒绝
    const h1 = s.project.devices.find((d) => d.kind === 'host' && d.name === 'H1')!;
    const before = useLab.getState();
    const r = before.sendFrame(h1.id, '02:00:00:00:00:99', 10, 8);
    expect(r).toBeNull();
  });

  it('runIdle 后数据树与定义一致，且可发帧', () => {
    const s = useLab.getState();
    s.runIdle();
    const after = useLab.getState();
    const target = computeTree(after.project.devices, after.project.links, after.project.coordinator.epoch, 0);
    const active = after.project.coordinator.active!;
    expect(active).not.toBeNull();
    expect(active.edges.length).toBe(target.edges.length);
    const h1 = after.project.devices.find((d) => d.kind === 'host' && d.name === 'H1')!;
    const h3 = after.project.devices.find((d) => d.kind === 'host' && d.name === 'H3')!;
    const frame = after.sendFrame(h1.id, h3.kind === 'host' ? h3.mac : 'ff:ff:ff:ff:ff:ff', 10, 8);
    expect(frame).not.toBeNull();
    after.runIdle();
    expect(useLab.getState().project.hostRuntime[h3.id].received.length).toBeGreaterThan(0);
  });

  it('切换集中/分布方式会进入新纪元并重新收敛', () => {
    const s = useLab.getState();
    s.runIdle();
    const epoch1 = useLab.getState().project.coordinator.epoch;
    useLab.getState().setProtocol({ mode: 'distributed' });
    const afterSwitch = useLab.getState().project;
    expect(afterSwitch.coordinator.mode).toBe('distributed');
    expect(afterSwitch.coordinator.epoch).toBe(epoch1 + 1);
    expect(afterSwitch.coordinator.paused).toBe(true);
    useLab.getState().runIdle();
    expect(useLab.getState().project.coordinator.paused).toBe(false);
  });

  it('拔线通过 store 也会进入新纪元并最终改道', () => {
    useLab.getState().runIdle();
    const s = useLab.getState();
    const l13 = s.project.links.find((l) => {
      const a = s.project.devices.find((d) => d.id === l.a.deviceId);
      const b = s.project.devices.find((d) => d.id === l.b.deviceId);
      return (a?.name === 'SW1' && b?.name === 'SW3') || (a?.name === 'SW3' && b?.name === 'SW1');
    })!;
    const epoch = s.project.coordinator.epoch;
    useLab.getState().toggleLinkConnected(l13.id);
    expect(useLab.getState().project.coordinator.epoch).toBe(epoch + 1);
    expect(useLab.getState().project.coordinator.paused).toBe(true);
    useLab.getState().runIdle();
    const t = useLab.getState().project.coordinator.active!;
    const sw2 = useLab.getState().project.devices.find((d) => d.kind === 'switch' && d.name === 'SW2')!;
    const role3 = Object.values(t.roles).find((r) => r.bridgeId === 3)!;
    expect(role3.parent?.parentId).toBe(sw2.id);
  });

  it('关闭协议后恢复普通转发且纪元字段为 0', () => {
    useLab.getState().runIdle();
    useLab.getState().setProtocol({ enabled: false });
    const s = useLab.getState();
    expect(s.project.coordinator.enabled).toBe(false);
    const h1 = s.project.devices.find((d) => d.kind === 'host' && d.name === 'H1')!;
    const frame = s.sendFrame(h1.id, '02:00:00:00:00:99', 10, 8);
    expect(frame?.epoch).toBe(0);
  });
});
