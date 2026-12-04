import { db, MAX_HISTORY, type HistoryEntry, type ProgressEntry } from './db';

/**
 * 观看历史跨端同步（客户端）。
 *
 * 原理：本地 IndexedDB 仍是主存，云端（/api/history，Netlify Blobs）是交换中心。
 * - 写：本地写完后把变更攒进 pendingPatch，2 秒防抖后一次 POST 推上去；
 *   切后台/关页面时立即 flush（keepalive，尽力送达）。
 * - 读：启动后拉一次；打开历史面板、窗口重新获得焦点时再拉（节流 60 秒）。
 * - 合并：按条目 last-write-wins；删除靠墓碑、清空靠 clearedAt 水位，
 *   避免已删记录被别端复活。
 * - 任何一步失败都静默降级为纯本地：历史照常看、照常记，只是不跨端。
 */

export interface HistoryPatch {
  upserts?: HistoryEntry[];
  progressUpserts?: ProgressEntry[];
  progressDeletes?: string[];
  deletes?: string[];
  clearedAt?: number;
}

interface CloudState {
  entries: HistoryEntry[];
  progress: ProgressEntry[];
  deleted: Record<string, number>;
  clearedAt: number;
  updatedAt: number;
}

const API = '/api/history';
const PULL_MIN_INTERVAL_MS = 60_000;
const PUSH_DEBOUNCE_MS = 2000;

let lastPullAt = 0;
let pullInFlight: Promise<boolean> | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: HistoryPatch = {};
let syncInitDone = false;

function mergePatch(target: HistoryPatch, patch: HistoryPatch): void {
  if (patch.upserts?.length) {
    const byId = new Map((target.upserts ?? []).map((e) => [e.id, e]));
    for (const e of patch.upserts) byId.set(e.id, e);
    target.upserts = [...byId.values()];
  }
  if (patch.progressUpserts?.length) {
    const byKey = new Map((target.progressUpserts ?? []).map((p) => [p.key, p]));
    for (const p of patch.progressUpserts) byKey.set(p.key, p);
    target.progressUpserts = [...byKey.values()];
  }
  if (patch.progressDeletes?.length) {
    target.progressDeletes = [...new Set([...(target.progressDeletes ?? []), ...patch.progressDeletes])];
  }
  if (patch.deletes?.length) {
    target.deletes = [...new Set([...(target.deletes ?? []), ...patch.deletes])];
  }
  if (patch.clearedAt) {
    target.clearedAt = Math.max(target.clearedAt ?? 0, patch.clearedAt);
  }
}

function patchIsEmpty(p: HistoryPatch): boolean {
  return (
    !p.upserts?.length &&
    !p.progressUpserts?.length &&
    !p.progressDeletes?.length &&
    !p.deletes?.length &&
    !p.clearedAt
  );
}

/** 把云端状态合并进本地库（不覆盖本地更新的条目，不复活已删记录） */
async function applyCloudState(state: CloudState): Promise<void> {
  // 本地还没推出去的变更优先：别让一次拉取复活刚删的记录
  const pendingDeletes = new Set(pendingPatch.deletes ?? []);
  const pendingProgressDeletes = new Set(pendingPatch.progressDeletes ?? []);
  const pendingClearedAt = pendingPatch.clearedAt ?? 0;

  for (const e of state.entries) {
    if (pendingDeletes.has(e.id)) continue;
    if (e.timestamp < pendingClearedAt) continue;
    const local = await db.history.get(e.id);
    if (!local || e.timestamp >= local.timestamp) await db.history.put(e);
  }
  for (const [id, deletedAt] of Object.entries(state.deleted)) {
    const local = await db.history.get(id);
    if (local && local.timestamp <= deletedAt) await db.history.delete(id);
  }
  if (state.clearedAt > 0) {
    await db.history.where('timestamp').below(state.clearedAt).delete();
    await db.progress.where('updatedAt').below(state.clearedAt).delete();
  }
  for (const p of state.progress) {
    if (pendingProgressDeletes.has(p.key)) continue;
    if (p.updatedAt < pendingClearedAt) continue;
    const local = await db.progress.get(p.key);
    if (!local || p.updatedAt >= local.updatedAt) await db.progress.put(p);
  }
  // 与本地淘汰上限保持一致
  const count = await db.history.count();
  if (count > MAX_HISTORY) {
    const oldest = await db.history.orderBy('timestamp').limit(count - MAX_HISTORY).toArray();
    await db.history.bulkDelete(oldest.map((o) => o.id));
  }
}

/** 从云端拉取并合并（节流；未登录/离线/云端不可用时静默返回 false） */
export function pullHistoryFromCloud(force = false): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  const now = Date.now();
  if (!force && now - lastPullAt < PULL_MIN_INTERVAL_MS) return Promise.resolve(false);
  if (pullInFlight) return pullInFlight;
  lastPullAt = now;
  pullInFlight = (async () => {
    try {
      const res = await fetch(API, { method: 'GET', credentials: 'same-origin' });
      if (!res.ok) return false;
      const state = (await res.json()) as CloudState;
      if (!state || !Array.isArray(state.entries) || !Array.isArray(state.progress)) return false;
      await applyCloudState(state);
      return true;
    } catch {
      return false;
    } finally {
      pullInFlight = null;
    }
  })();
  return pullInFlight;
}

/** 把一批变更推上云端，成功后用回包里的合并状态再拉一次（顺带收别的端的变更） */
export async function pushHistoryToCloud(patch: HistoryPatch): Promise<boolean> {
  if (typeof window === 'undefined' || patchIsEmpty(patch)) return false;
  try {
    const res = await fetch(API, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
      keepalive: true,
    });
    if (!res.ok) return false;
    const state = (await res.json()) as CloudState;
    if (state && Array.isArray(state.entries) && Array.isArray(state.progress)) {
      await applyCloudState(state);
    }
    return true;
  } catch {
    return false;
  }
}

async function flushHistoryPush(): Promise<void> {
  pushTimer = null;
  const patch = pendingPatch;
  pendingPatch = {};
  if (patchIsEmpty(patch)) return;
  await pushHistoryToCloud(patch);
}

/** 本地写完后调用：变更先攒着，2 秒后一次推出去 */
export function scheduleHistoryPush(patch: HistoryPatch): void {
  if (typeof window === 'undefined') return;
  mergePatch(pendingPatch, patch);
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    void flushHistoryPush();
  }, PUSH_DEBOUNCE_MS);
}

/** 全站只调一次：启动拉取 + 切回前台拉取 + 切后台/关页面时把攒着的变更推出去 */
export function initHistorySync(): void {
  if (typeof window === 'undefined' || syncInitDone) return;
  syncInitDone = true;
  // 首屏后再拉，不挡交互
  setTimeout(() => {
    void pullHistoryFromCloud(true);
  }, 3000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushHistoryPush();
    else void pullHistoryFromCloud();
  });
  window.addEventListener('pagehide', () => {
    void flushHistoryPush();
  });
  window.addEventListener('focus', () => {
    void pullHistoryFromCloud();
  });
}
