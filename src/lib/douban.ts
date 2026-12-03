import type { DoubanItem } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { fetchHotList, type HotListId } from './douban-weekly';

/**
 * 豆瓣推荐数据获取（服务端直连，带内存缓存与降级链）。
 * 旧版在浏览器里经公共 CORS 代理请求豆瓣（隐私差且不稳定），
 * 重构后由服务端直连，仅在直连被拒时降级到公共代理。
 */

const DOUBAN_API = 'https://movie.douban.com/j/search_subjects';
const CACHE_TTL = 10 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface DoubanRawSubject {
  id: string;
  title: string;
  cover: string;
  rate: string;
  url?: string;
}

function fallbackProxies(): string[] {
  const proxies: string[] = [];
  if (process.env.FALLBACK_CORS_PROXY) proxies.push(process.env.FALLBACK_CORS_PROXY);
  return proxies;
}

export async function fetchDoubanRecommend(
  type: 'movie' | 'tv',
  tag: string,
  pageStart: number,
  pageSize: number
): Promise<DoubanItem[]> {
  const cacheKey = `douban:${type}:${tag}:${pageStart}:${pageSize}`;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const target = `${DOUBAN_API}?type=${type}&tag=${encodeURIComponent(tag)}&sort=recommend&page_limit=${pageSize}&page_start=${pageStart}`;

  let raw: DoubanRawSubject[] | undefined;

  // 1) 服务端直连
  try {
    const res = await fetchUpstream(target, {
      timeoutMs: 8000,
      headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
      raw = data.subjects;
    }
  } catch {
    // 忽略，走降级
  }

  // 2) 降级：经 FALLBACK_CORS_PROXY
  if (!raw) {
    for (const proxy of fallbackProxies()) {
      try {
        const res = await fetchUpstream(proxy + encodeURIComponent(target), {
          timeoutMs: 8000,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
          raw = data.subjects;
          if (raw) break;
        }
      } catch {
        // 继续尝试下一个
      }
    }
  }

  let items: DoubanItem[] = (raw ?? []).map((s) => ({
    id: s.id,
    title: s.title,
    cover: s.cover,
    rating: s.rate && s.rate !== '0' ? s.rate : undefined,
    isTv: type === 'tv',
  }));

  // 豆瓣搜索接口对剧集全量返回空、部分电影标签只有几条时，用每周更新的影视热榜（60s API 聚合 + 百度热播）兜底，保证首页 7 个分类都不空。
  if (pageStart === 0 && items.length < 10) {
    const lists: HotListId[] =
      type === 'tv'
        ? tag === '综艺'
          ? ['douban_show_chinese', 'douban_show_global']
          : tag === '国产剧'
            ? ['douban_tv_chinese']
            : tag === '热门'
              ? ['douban_tv_chinese', 'douban_tv_global']
              : ['douban_tv_global']
        : ['douban_movie_weekly'];
    const seen = new Set(items.map((i) => i.id));
    for (const id of lists) {
      try {
        for (const item of await fetchHotList(id)) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            items.push({ ...item, isTv: type === 'tv' });
          }
        }
      } catch {
        // 单个榜单失败就跳过，不影响其他榜单
      }
      if (items.length >= pageSize) break;
    }
    items = items.slice(0, pageSize);
  }

  if (items.length === 0) throw new Error('豆瓣推荐获取失败');

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}
