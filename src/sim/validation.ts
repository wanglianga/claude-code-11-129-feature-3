import { BROADCAST_MAC, DeviceConfig, Frame, LinkConfig, MacAddress } from './types';

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** 校验 48 位十六进制 MAC（小写冒号格式），返回规范化结果或错误信息 */
export function normalizeMac(input: string): { ok: true; mac: MacAddress } | { ok: false; error: string } {
  const mac = input.trim().toLowerCase();
  if (!MAC_RE.test(mac)) {
    return { ok: false, error: 'MAC 地址格式应为 6 组两位十六进制，如 0a:1b:2c:3d:4e:5f' };
  }
  if (mac === BROADCAST_MAC) {
    return { ok: false, error: '该地址是广播地址，不能分配给主机' };
  }
  return { ok: true, mac };
}

export function isBroadcast(mac: MacAddress): boolean {
  return mac === BROADCAST_MAC;
}

/** 由序号生成可预测的单播 MAC（第 1 字节最低位为 0） */
export function macFromIndex(n: number): MacAddress {
  const b = [0x02, 0, 0, 0, 0, 0];
  let v = n;
  for (let i = 5; i >= 1; i--) {
    b[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return b.map((x) => x.toString(16).padStart(2, '0')).join(':');
}

export function validateFrameInput(input: {
  src: MacAddress;
  dst: string;
  payloadBytes: number;
  budget: number;
}): { ok: true; frame: Pick<Frame, 'src' | 'dst' | 'payloadBytes' | 'budget'> } | { ok: false; error: string } {
  const raw = input.dst.trim().toLowerCase();
  const dstNorm = raw === BROADCAST_MAC ? { ok: true as const, mac: BROADCAST_MAC } : normalizeMac(raw);
  if (!dstNorm.ok) return { ok: false, error: dstNorm.error };
  if (!Number.isInteger(input.payloadBytes) || input.payloadBytes <= 0) {
    return { ok: false, error: '有效载荷必须为非空正整数字节' };
  }
  if (!Number.isInteger(input.budget) || input.budget < 0) {
    return { ok: false, error: '转发预算必须为非负整数' };
  }
  return {
    ok: true,
    frame: { src: input.src, dst: dstNorm.mac, payloadBytes: input.payloadBytes, budget: input.budget },
  };
}

export function validateLinkParams(rate: number, prop: number): string | null {
  if (!Number.isFinite(rate) || rate <= 0) return '链路速率必须为正数（字节/毫秒）';
  if (!Number.isInteger(prop) || prop < 0) return '传播延迟必须为非负整数毫秒';
  return null;
}

export function validateCost(cost: number): string | null {
  if (!Number.isInteger(cost) || cost <= 0) return '链路成本必须为正整数';
  return null;
}

/** 序列化占用的整数毫秒：ceil(载荷字节数 / 每毫秒速率) */
export function serializationMs(payloadBytes: number, rateBytesPerMs: number): number {
  return Math.ceil(payloadBytes / rateBytesPerMs);
}

/** 校验整份工程配置（设备、链路端口占用、参数范围、MAC 唯一性） */
export function validateTopology(devices: DeviceConfig[], links: LinkConfig[]): string | null {
  const ids = new Set<string>();
  const macs = new Set<MacAddress>();
  const bridgeIds = new Set<number>();
  for (const d of devices) {
    if (ids.has(d.id)) return `设备 id 重复：${d.id}`;
    ids.add(d.id);
    if (d.kind === 'host') {
      const mac = normalizeMac(d.mac);
      if (!mac.ok) return `主机 ${d.name}：${mac.error}`;
      if (macs.has(mac.mac)) return `MAC 地址重复：${mac.mac}`;
      macs.add(mac.mac);
    } else {
      if (!Number.isInteger(d.bridgeId) || d.bridgeId <= 0) return `交换机 ${d.name} 的桥编号必须为正整数`;
      if (bridgeIds.has(d.bridgeId)) return `桥编号重复：${d.bridgeId}（每台交换机必须唯一可排序）`;
      bridgeIds.add(d.bridgeId);
      if (!Number.isInteger(d.portCount) || d.portCount <= 0) return `交换机 ${d.name} 端口数必须为正整数`;
      if (!Number.isInteger(d.bufferCapacity) || d.bufferCapacity <= 0)
        return `交换机 ${d.name} 缓冲容量必须为正整数`;
      if (!Number.isInteger(d.agingMs) || d.agingMs <= 0) return `交换机 ${d.name} 学习寿命必须为正整数毫秒`;
    }
  }
  const occupied = new Set<string>();
  for (const l of links) {
    const da = devices.find((d) => d.id === l.a.deviceId);
    const db = devices.find((d) => d.id === l.b.deviceId);
    if (!da || !db) return `链路 ${l.id} 引用了不存在的设备`;
    if (da.kind === 'switch' && l.a.port >= da.portCount) return `链路 ${l.id} 的端口超出 ${da.name} 端口数`;
    if (db.kind === 'switch' && l.b.port >= db.portCount) return `链路 ${l.id} 的端口超出 ${db.name} 端口数`;
    if (da.kind === 'host' && l.a.port !== 0) return `主机 ${da.name} 只有端口 0`;
    if (db.kind === 'host' && l.b.port !== 0) return `主机 ${db.name} 只有端口 0`;
    const ka = `${l.a.deviceId}:${l.a.port}`;
    const kb = `${l.b.deviceId}:${l.b.port}`;
    if (occupied.has(ka) || occupied.has(kb)) return `端口被重复占用：${ka} / ${kb}`;
    occupied.add(ka);
    occupied.add(kb);
    const err = validateLinkParams(l.rateBytesPerMs, l.propagationMs);
    if (err) return `链路 ${l.id}：${err}`;
    const costErr = validateCost(l.cost);
    if (costErr) return `链路 ${l.id}：${costErr}`;
  }
  return null;
}
