// 챔피언 티어표: 최신·직전 패치 누적값의 판수·승수로 아수라장 챔피언별 승률·픽률·등급을 계산합니다.
import { aggKey, type ChampAgg } from './aggregate';
import { upstash, type RedisLike } from './redis';
import { latestPatches, loadAggs } from './store';
import type { AugmentOverall, ChampionStat, ChampionTierResponse, PatchMovers } from './types';

export const AUGMENT_MIN_GAMES = 30; // 전체 증강 목록에 넣는 최소 판수
export const AUGMENT_BEST_MIN_GAMES = 15; // '잘 맞는 챔피언'에 넣는 그 챔피언·증강 최소 판수
const AUGMENT_BEST_LIMIT = 10; // 앱 목록은 3명, 상세 화면은 전부

// 챔피언별 증강 [판수, 승수] → 증강별 전체 성적과 잘 맞는 챔피언. total: 전체 표본 수 (픽률 분모)
export function computeAugmentOverall(
  perChampion: Map<number, Record<string, [number, number]>>,
  total: number,
  opts: { minGames: number; bestMinGames: number } = { minGames: AUGMENT_MIN_GAMES, bestMinGames: AUGMENT_BEST_MIN_GAMES },
): AugmentOverall[] {
  const by = new Map<string, { g: number; w: number; champs: { championId: number; games: number; winRate: number }[] }>();
  for (const [championId, rec] of perChampion) {
    for (const [key, [g, w]] of Object.entries(rec)) {
      const cur = by.get(key) ?? { g: 0, w: 0, champs: [] };
      cur.g += g;
      cur.w += w;
      if (g >= opts.bestMinGames) cur.champs.push({ championId, games: g, winRate: round4(w / g) });
      by.set(key, cur);
    }
  }
  return [...by.entries()]
    .filter(([, a]) => a.g >= opts.minGames)
    .map(([key, a]) => ({
      key,
      games: a.g,
      winRate: round4(a.w / a.g),
      pickRate: total > 0 ? round4(a.g / total) : 0,
      best: a.champs.sort((x, y) => y.winRate - x.winRate || y.games - x.games).slice(0, AUGMENT_BEST_LIMIT),
    }))
    .sort((x, y) => y.games - x.games);
}

type GW = { g: number; w: number };
export const MOVER_MIN_CHAMPION = 50; // 패치마다 이 판수 이상인 챔피언만
export const MOVER_MIN_AUGMENT = 100; // 증강은 고른 횟수 기준
const MOVER_MIN_CHANGE = 1; // %p 미만 변화는 빼기
const MOVER_LIMIT = 5;

// 최신 vs 직전 패치 승률 차이. 두 패치 모두 minGames 이상인 것만, 차이 큰 순 위·아래 MOVER_LIMIT개씩
export function computeMovers(cur: Map<number, GW>, prev: Map<number, GW>, minGames: number): PatchMovers {
  const rows = [...cur.entries()]
    .map(([id, c]) => ({ id, c, p: prev.get(id) }))
    .filter((x): x is { id: number; c: GW; p: GW } => !!x.p && x.c.g >= minGames && x.p.g >= minGames)
    .map(({ id, c, p }) => {
      const winRate = c.w / c.g;
      const prevWinRate = p.w / p.g;
      return { id, games: c.g, winRate: round4(winRate), prevWinRate: round4(prevWinRate), change: Math.round((winRate - prevWinRate) * 1000) / 10 };
    })
    .filter((x) => Math.abs(x.change) >= MOVER_MIN_CHANGE);
  return {
    up: rows.filter((x) => x.change > 0).sort((a, b) => b.change - a.change).slice(0, MOVER_LIMIT),
    down: rows.filter((x) => x.change < 0).sort((a, b) => a.change - b.change).slice(0, MOVER_LIMIT),
  };
}

// 판수가 적은 챔피언의 승률이 튀지 않도록, 이 판수만큼 전체 평균 승률을 섞어 보정합니다.
const PRIOR_GAMES = 30;
const round4 = (x: number) => Math.round(x * 10000) / 10000;

// 보정 승률이 평균보다 몇 %p 높은지로 S~D (챔피언 승률은 증강보다 폭이 좁아 기준도 좁게)
export function championTier(diffPct: number): ChampionStat['tier'] {
  return diffPct >= 3 ? 'S' : diffPct >= 1 ? 'A' : diffPct > -1 ? 'B' : diffPct > -3 ? 'C' : 'D';
}

export function computeChampionTiers(byChampion: Map<number, { g: number; w: number }>): ChampionStat[] {
  const entries = [...byChampion.entries()].filter(([, a]) => a.g > 0);
  const totalSamples = entries.reduce((n, [, a]) => n + a.g, 0);
  if (totalSamples === 0) return [];
  const mean = entries.reduce((n, [, a]) => n + a.w, 0) / totalSamples;
  const games = totalSamples / 10; // 한 경기에 챔피언 10명
  return entries
    .map(([championId, a]) => {
      const adjusted = (a.w + PRIOR_GAMES * mean) / (a.g + PRIOR_GAMES);
      return {
        championId,
        games: a.g,
        winRate: round4(a.w / a.g),
        pickRate: round4(a.g / games),
        tier: championTier((adjusted - mean) * 100),
        score: adjusted,
      };
    })
    .sort((x, y) => y.score - x.score)
    .map(({ score: _score, ...rest }) => rest);
}

// 챔피언 ID 전체 × 패치 2개를 MGET 한 번으로 읽습니다 (명령 수 = 요금).
export async function getChampionTiers(championIds: number[], queue: 2400, redis: RedisLike = upstash): Promise<ChampionTierResponse> {
  const patches = await latestPatches(redis, 2);
  if (patches.length === 0) return { queue, patches: [], games: 0, champions: [] };
  const keys = championIds.flatMap((id) => patches.map((p) => aggKey(queue, p, id)));
  const aggs = await loadAggs(redis, keys);
  const by = new Map<number, { g: number; w: number }>();
  for (const id of championIds) {
    for (const p of patches) {
      const a: ChampAgg | undefined = aggs.get(aggKey(queue, p, id));
      if (!a) continue;
      const cur = by.get(id) ?? { g: 0, w: 0 };
      by.set(id, { g: cur.g + a.g, w: cur.w + a.w });
    }
  }
  const champions = computeChampionTiers(by);
  const out: ChampionTierResponse = { queue, patches, games: Math.round(champions.reduce((n, c) => n + c.games, 0) / 10), champions };

  // 전체 증강: 두 패치 합, 챔피언별로 모아서
  const perChampion = new Map<number, Record<string, [number, number]>>();
  for (const id of championIds) {
    const rec: Record<string, [number, number]> = {};
    for (const p of patches) {
      for (const [k, [g, w]] of Object.entries(aggs.get(aggKey(queue, p, id))?.a ?? {})) {
        const cur = rec[k] ?? [0, 0];
        rec[k] = [cur[0] + g, cur[1] + w];
      }
    }
    if (Object.keys(rec).length > 0) perChampion.set(id, rec);
  }
  out.augments = computeAugmentOverall(perChampion, champions.reduce((n, c) => n + c.games, 0));

  if (patches.length < 2) return out;

  // 패치별로 챔피언 승률과 증강 승률(모든 챔피언 합)을 따로 모아 변화 계산
  const [patch, prevPatch] = patches;
  const champBy = (p: string) => {
    const m = new Map<number, GW>();
    for (const id of championIds) {
      const a = aggs.get(aggKey(queue, p, id));
      if (a && a.g > 0) m.set(id, { g: a.g, w: a.w });
    }
    return m;
  };
  const augBy = (p: string) => {
    const m = new Map<number, GW>();
    for (const id of championIds) {
      const a = aggs.get(aggKey(queue, p, id));
      for (const [k, [g, w]] of Object.entries(a?.a ?? {})) {
        const cur = m.get(Number(k)) ?? { g: 0, w: 0 };
        m.set(Number(k), { g: cur.g + g, w: cur.w + w });
      }
    }
    return m;
  };
  out.patchChange = {
    patch,
    prevPatch,
    champions: computeMovers(champBy(patch), champBy(prevPatch), MOVER_MIN_CHAMPION),
    augments: computeMovers(augBy(patch), augBy(prevPatch), MOVER_MIN_AUGMENT),
  };
  return out;
}
