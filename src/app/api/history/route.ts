import { NextResponse } from 'next/server';
import { getStore } from '@netlify/blobs';
import { guardRequest } from '@/lib/api-guard';
import type { HistoryEntry, ProgressEntry } from '@/lib/db';

export const runtime = 'nodejs';

/**
 * 观看历史云端同步（多端共用同一份记录）。
 *
 * 存储：Netlify Blobs（站点级 key-value，无需额外账号；数据量很小）。
 * 语义：按条目 last-write-wins（时间戳新者胜），删除用墓碑同步，
 * 清空用 clearedAt 水位同步。全部操作都要登录（复用站内密码会话守卫）。
 */

const STORE_NAME = 'yirantv-history';
const STATE_KEY = 'state.json';
const MAX_ENTRIES = 100;
const MAX_PROGRESS = 500;

interface CloudState {
  entries: HistoryEntry[];
  progress: ProgressEntry[];
  /** 墓碑：被删条目 id -> 删除时间（毫秒） */
  deleted: Record<string, number>;
  /** 清空水位：早于该时间的记录视为已清空 */
  clearedAt: number;
  updatedAt: number;
}

function emptyState(): CloudState {
  return { entries: [], progress: [], deleted: {}, clearedAt: 0, updatedAt: 0 };
}

const str = (v: unknown, max = 512): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/** 白名单式清洗：只收已知字段，长度与数值钳制，避免脏数据污染云端 */
function cleanEntry(raw: unknown): HistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const sourceKey = str(o.sourceKey, 128);
  const vodId = str(o.vodId, 512);
  if (!sourceKey || !vodId) return null;
  return {
    id: `${sourceKey}_${vodId}`,
    sourceKey,
    sourceUrl: str(o.sourceUrl, 2048) || undefined,
    vodId,
    title: str(o.title, 256) || '未知视频',
    pic: str(o.pic, 2048) || undefined,
    episodeIndex: Math.max(0, Math.floor(num(o.episodeIndex))),
    totalEpisodes: Math.max(0, Math.floor(num(o.totalEpisodes))),
    playbackPosition: Math.max(0, num(o.playbackPosition)),
    duration: Math.max(0, num(o.duration)),
    timestamp: Math.max(0, num(o.timestamp)),
  };
}

function cleanProgress(raw: unknown): ProgressEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const key = str(o.key, 512);
  if (!key) return null;
  return {
    key,
    position: Math.max(0, num(o.position)),
    duration: Math.max(0, num(o.duration)),
    updatedAt: Math.max(0, num(o.updatedAt)),
  };
}

function cleanState(raw: unknown): CloudState {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  const o = raw as Record<string, unknown>;
  if (Array.isArray(o.entries)) {
    for (const e of o.entries.slice(0, MAX_ENTRIES)) {
      const c = cleanEntry(e);
      if (c) s.entries.push(c);
    }
  }
  if (Array.isArray(o.progress)) {
    for (const p of o.progress.slice(0, MAX_PROGRESS)) {
      const c = cleanProgress(p);
      if (c) s.progress.push(c);
    }
  }
  if (o.deleted && typeof o.deleted === 'object') {
    for (const [k, v] of Object.entries(o.deleted as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) s.deleted[str(k, 512)] = v;
    }
  }
  s.clearedAt = Math.max(0, num(o.clearedAt));
  s.updatedAt = Math.max(0, num(o.updatedAt));
  return s;
}

async function loadState(): Promise<CloudState> {
  const store = getStore(STORE_NAME);
  const raw = await store.get(STATE_KEY, { type: 'json' });
  return cleanState(raw);
}

async function saveState(state: CloudState): Promise<void> {
  const store = getStore(STORE_NAME);
  await store.setJSON(STATE_KEY, { ...state, updatedAt: Date.now() });
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    return NextResponse.json(await loadState());
  } catch {
    return NextResponse.json({ error: '云端历史暂不可用' }, { status: 503 });
  }
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  let body: unknown;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: '请求内容不是合法 JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  try {
    const state = await loadState();
    const now = Date.now();

    // 清空：丢弃早于水位的记录，墓碑也一并清理
    if (typeof b.clearedAt === 'number' && b.clearedAt > state.clearedAt) {
      const at = b.clearedAt;
      state.clearedAt = at;
      state.entries = state.entries.filter((e) => e.timestamp >= at);
      state.progress = state.progress.filter((p) => p.updatedAt >= at);
      for (const k of Object.keys(state.deleted)) {
        if (state.deleted[k] < at) delete state.deleted[k];
      }
    }

    // 单条删除：记墓碑 + 从列表移除
    if (Array.isArray(b.deletes)) {
      for (const id of b.deletes.slice(0, MAX_ENTRIES)) {
        if (typeof id !== 'string' || !id) continue;
        const key = id.slice(0, 512);
        state.deleted[key] = now;
        state.entries = state.entries.filter((e) => e.id !== key);
      }
    }

    // 历史条目：时间戳新者胜，保留最新 100 条
    if (Array.isArray(b.upserts)) {
      const byId = new Map(state.entries.map((e) => [e.id, e]));
      for (const raw of b.upserts.slice(0, MAX_ENTRIES)) {
        const e = cleanEntry(raw);
        if (!e) continue;
        const existing = byId.get(e.id);
        if (!existing || e.timestamp >= existing.timestamp) byId.set(e.id, e);
      }
      state.entries = [...byId.values()]
        .sort((a, b2) => b2.timestamp - a.timestamp)
        .slice(0, MAX_ENTRIES);
    }

    // 分集进度：updatedAt 新者胜，保留最新 500 条
    if (Array.isArray(b.progressUpserts)) {
      const byKey = new Map(state.progress.map((p) => [p.key, p]));
      for (const raw of b.progressUpserts.slice(0, MAX_PROGRESS)) {
        const p = cleanProgress(raw);
        if (!p) continue;
        const existing = byKey.get(p.key);
        if (!existing || p.updatedAt >= existing.updatedAt) byKey.set(p.key, p);
      }
      state.progress = [...byKey.values()].slice(0, MAX_PROGRESS);
    }

    // 分集进度删除（单集看完清进度时用）
    if (Array.isArray(b.progressDeletes)) {
      const del = new Set(
        b.progressDeletes.filter((k): k is string => typeof k === 'string').map((k) => k.slice(0, 512))
      );
      state.progress = state.progress.filter((p) => !del.has(p.key));
    }

    await saveState(state);
    return NextResponse.json(state);
  } catch {
    return NextResponse.json({ error: '云端历史暂不可用' }, { status: 503 });
  }
}
