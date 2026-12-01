import { openDB, type IDBPDatabase } from 'idb';
import { Project } from '../sim/types';
import { validateTopology } from '../sim/validation';
import { createBridgeRuntime, createCoordinatorState } from '../sim/project';

/**
 * IndexedDB 工程仓库。
 * stores:
 *   projects —— 用户显式保存的工程（含拓扑、运行态、时钟、学习寿命与链路参数）
 *   kv       —— 自动保存槽等单值数据
 * 全程只在浏览器本地存储虚构教学数据，不涉及任何真实网卡流量。
 */

const DB_NAME = 'lan-lab-bench';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_KV = 'kv';
const AUTOSAVE_KEY = 'autosave';

export interface ProjectRecord {
  id: string;
  name: string;
  updatedAt: number;
  data: Project;
}

export interface ProjectMeta {
  id: string;
  name: string;
  updatedAt: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains(STORE_PROJECTS)) {
          database.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains(STORE_KV)) {
          database.createObjectStore(STORE_KV);
        }
      },
    });
  }
  return dbPromise;
}

export async function listProjects(): Promise<ProjectMeta[]> {
  const all = (await (await db()).getAll(STORE_PROJECTS)) as ProjectRecord[];
  return all
    .map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveProject(record: ProjectRecord): Promise<void> {
  const err = validateTopology(record.data.devices, record.data.links);
  if (err) throw new Error(`工程校验失败，未保存：${err}`);
  await (await db()).put(STORE_PROJECTS, record);
}

export async function loadProject(id: string): Promise<Project | null> {
  const rec = (await (await db()).get(STORE_PROJECTS, id)) as ProjectRecord | undefined;
  return rec ? migrate(rec.data) : null;
}

export async function deleteProject(id: string): Promise<void> {
  await (await db()).delete(STORE_PROJECTS, id);
}

/** 自动保存：暂停/恢复所依赖的完整运行态都在 Project 内，刷新页面后可从此恢复 */
export async function putAutosave(project: Project): Promise<void> {
  await (await db()).put(STORE_KV, { at: Date.now(), data: project }, AUTOSAVE_KEY);
}

export async function getAutosave(): Promise<{ at: number; data: Project } | null> {
  const v = await (await db()).get(STORE_KV, AUTOSAVE_KEY);
  if (!v) return null;
  return { at: v.at, data: migrate(v.data) };
}

export async function clearAutosave(): Promise<void> {
  await (await db()).delete(STORE_KV, AUTOSAVE_KEY);
}

/** 导出为可下载的 JSON 文本 */
export function projectToJson(project: Project): string {
  return JSON.stringify(project, null, 2);
}

/** 导入 JSON 并做结构与拓扑校验 */
export function projectFromJson(text: string): Project {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('不是合法的 JSON 文件');
  }
  const p = migrate(raw);
  const err = validateTopology(p.devices, p.links);
  if (err) throw new Error(`工程文件校验失败：${err}`);
  return p;
}

/** 轻量迁移：补齐后续版本可能新增的字段，保证旧存档可恢复 */
function migrate(raw: unknown): Project {
  if (typeof raw !== 'object' || raw === null) throw new Error('工程数据结构无效');
  const p = raw as Partial<Project>;
  if (!Array.isArray(p.devices) || !Array.isArray(p.links)) throw new Error('工程数据缺少 devices/links');
  p.version = 1;
  p.logs ??= [];
  p.hops ??= [];
  p.inFlight ??= [];
  p.sentFrames ??= [];
  p.switchRuntime ??= {};
  p.hostRuntime ??= {};
  p.now ??= 0;
  p.nextFrameNo ??= 1;
  p.nextEventSeq ??= 1;
  p.nextCopyId ??= 1;
  p.ctrlInFlight ??= [];
  p.ctrlLog ??= [];
  p.bridgeRuntime ??= {};
  p.coordinator ??= createCoordinatorState();
  const co = p.coordinator;
  co.enabled ??= false;
  co.mode ??= 'central';
  co.ctrlDelayMs ??= 5;
  co.epoch ??= 0;
  co.epochStartedAt ??= 0;
  co.proposed ??= null;
  co.active ??= null;
  co.acked ??= [];
  co.paused ??= false;
  co.pauseBeganAt ??= null;
  co.totalPauseMs ??= 0;
  co.lastResumeAt ??= null;
  co.reports ??= [];
  co.proposalSent ??= false;
  co.reported ??= [];
  co.reportedEdges ??= {};
  co.discarded ??= 0;
  co.ctrlSent ??= 0;
  co.ctrlDelivered ??= 0;
  co.nextTickAt ??= null;
  co.nextCtrlId ??= 1;
  co.mismatchRounds ??= 0;
  co.staleTrees ??= 0;
  // 旧工程无桥编号：按出现顺序补 unique 编号
  let nextBridge = 1;
  const usedBridges = new Set<number>();
  for (const d of p.devices ?? []) {
    if (d.kind === 'switch') {
      if (typeof (d as { bridgeId?: number }).bridgeId !== 'number') (d as { bridgeId: number }).bridgeId = 0;
    }
  }
  for (const d of p.devices ?? []) {
    if (d.kind === 'switch' && usedBridges.has(d.bridgeId)) d.bridgeId = 0;
    if (d.kind === 'switch' && d.bridgeId > 0) usedBridges.add(d.bridgeId);
  }
  for (const d of p.devices ?? []) {
    if (d.kind === 'switch' && d.bridgeId === 0) {
      while (usedBridges.has(nextBridge)) nextBridge++;
      d.bridgeId = nextBridge;
      usedBridges.add(nextBridge);
    }
  }
  for (const l of p.links ?? []) {
    if (typeof (l as { cost?: number }).cost !== 'number' || !Number.isInteger(l.cost) || l.cost <= 0) {
      (l as { cost: number }).cost = 1;
    }
  }
  for (const h of Object.values(p.hostRuntime)) {
    h.received ??= [];
    h.linkBusyUntil ??= 0;
  }
  for (const s of Object.values(p.switchRuntime)) {
    s.table ??= [];
    s.sharedQueue ??= [];
    s.portQueues ??= [];
    s.transmitting ??= [];
    s.bufferUsed ??= 0;
  }
  for (const d of p.devices ?? []) {
    if (d.kind === 'switch') {
      const br = p.bridgeRuntime![d.id] ?? createBridgeRuntime();
      br.participating ??= false;
      br.viewEpoch ??= 0;
      br.activeEpoch ??= 0;
      br.stableParent ??= null;
      br.stableDistance ??= 0;
      br.stableRoot ??= 0;
      br.best ??= [];
      br.ackedEpoch ??= 0;
      br.stableRounds ??= 0;
      br.reportedEpoch ??= 0;
      br.heardFrom ??= [];
      br.lastBestSig ??= '';
      p.bridgeRuntime![d.id] = br;
    }
  }
  for (const f of p.inFlight ?? []) f.frame.epoch ??= co.enabled ? co.epoch : 0;
  for (const e of p.sentFrames ?? []) e.frame.epoch ??= co.enabled ? co.epoch : 0;
  return p as Project;
}
