// POST /api/aram/combo-ingest 처리: 경기 상세 없이 '한 사람의 한 판 증강과 승패'만 받아 증강 조합에 더합니다
// (바로 더하지 않고 대기 목록에 넣음 → pending.ts가 몇 시간마다 한꺼번에).
// 데스크톱 앱이 다른 유저 전적 목록(그 사람 기록만 들어 있음)에서 뽑아 보냅니다.
// 같은 판·같은 챔피언은 한 번만 셉니다 (경기 상세로 들어온 경우와도 겹치지 않게 같은 기록을 씀).
import { isRecentPatch, patchOf, sampleOf, type Sample } from './aggregate';
import type { ItemClasses } from './items';
import { mergeDue, queueSamples } from './pending';
import type { Cmd, RedisLike } from './redis';
import { filterUnseenGames, tryLock, unlock } from './store';
import type { ComboSampleIn, IngestResponse } from './types';

export const COMBO_SEEN_KEY = 'aram:seen:combo';
export const MAX_COMBO_SAMPLES = 200;
const MIN_GAME_SECONDS = 300;
const VERSION = /^\d{1,2}\.\d{1,2}\.\d+/;

const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function isValidComboSample(x: any): x is ComboSampleIn {
  return (
    x != null &&
    isInt(x.gameId, 1, 1e12) &&
    typeof x.gameVersion === 'string' &&
    VERSION.test(x.gameVersion) &&
    isInt(x.gameDuration, 0, 36_000) &&
    typeof x.earlySurrender === 'boolean' &&
    isInt(x.championId, 1, 999) &&
    typeof x.win === 'boolean' &&
    Array.isArray(x.augments) &&
    x.augments.length <= 6 &&
    x.augments.every((a: unknown) => isInt(a, 0, 99_999)) &&
    (x.items === undefined || (Array.isArray(x.items) && x.items.length === 7 && x.items.every((i: unknown) => isInt(i, 0, 999_999)))) &&
    (x.spell1Id === undefined || isInt(x.spell1Id, 0, 99_999)) &&
    (x.spell2Id === undefined || isInt(x.spell2Id, 0, 99_999))
  );
}

// 빌드 집계용 표본: 아이템·스펠까지 있는 것만
const hasBuild = (x: ComboSampleIn): x is ComboSampleIn & { items: number[]; spell1Id: number; spell2Id: number } =>
  Array.isArray(x.items) && Number.isInteger(x.spell1Id) && Number.isInteger(x.spell2Id);

// 빌드 집계(챔피언 누적값)에 센 '판:챔피언'. 경기 상세로 들어온 판(SEEN_GAME_KEY)과 서로 겹치지 않게 씀.
// 조합용 COMBO_SEEN_KEY와 따로 두는 이유: 예전 앱은 조합만 보내서, 그 표본은 빌드에 아직 안 들어갔음
export const SAMPLE_SEEN_KEY = 'aram:seen:sample';

export async function filterUnseenSamples<T extends { gameId: number; championId: number }>(r: RedisLike, xs: T[]): Promise<T[]> {
  if (xs.length === 0) return [];
  const flags = await r.cmd<number[]>(['SMISMEMBER', SAMPLE_SEEN_KEY, ...xs.map((x) => comboSeenId(x.gameId, x.championId))]);
  return xs.filter((_, i) => !flags[i]);
}

export function parseComboRequest(body: unknown): { samples: unknown[] } | null {
  const samples = (body as any)?.samples;
  if (!Array.isArray(samples) || samples.length === 0 || samples.length > MAX_COMBO_SAMPLES) return null;
  return { samples };
}

export const comboSeenId = (gameId: number, championId: number) => `${gameId}:${championId}`;

// 아직 조합에 안 센 표본만 남김 (SMISMEMBER 1번)
export async function filterUnseenCombos<T extends { gameId: number; championId: number }>(r: RedisLike, xs: T[]): Promise<T[]> {
  if (xs.length === 0) return [];
  const flags = await r.cmd<number[]>(['SMISMEMBER', COMBO_SEEN_KEY, ...xs.map((x) => comboSeenId(x.gameId, x.championId))]);
  return xs.filter((_, i) => !flags[i]);
}

type SeenId = { gameId: number; championId: number };
const seenCmd = (key: string, xs: SeenId[]): Cmd[] => (xs.length === 0 ? [] : [['SADD', key, ...xs.map((x) => comboSeenId(x.gameId, x.championId))]]);
export const combosSeenCmd = (xs: SeenId[]) => seenCmd(COMBO_SEEN_KEY, xs);

const toSample = (x: ComboSampleIn): Sample => ({
  queue: 2400,
  patch: patchOf(x.gameVersion),
  championId: x.championId,
  win: x.win,
  rune: null,
  spell: '',
  items: [],
  boots: null,
  augments: [...new Set(x.augments.filter((a) => a > 0))],
});

export async function ingestComboSamples(redis: RedisLike, latestPatch: string, raw: unknown[], classes: ItemClasses, now = Date.now()): Promise<IngestResponse | 'locked'> {
  const usable: ComboSampleIn[] = [];
  const inBatch = new Set<string>();
  let rejected = 0;
  let duplicates = 0;
  for (const x of raw) {
    if (
      !isValidComboSample(x) ||
      x.gameDuration < MIN_GAME_SECONDS ||
      x.earlySurrender ||
      x.augments.filter((a) => a > 0).length < 2 ||
      !isRecentPatch(patchOf(x.gameVersion), latestPatch)
    ) {
      rejected++;
      continue;
    }
    const id = comboSeenId(x.gameId, x.championId);
    if (inBatch.has(id)) duplicates++;
    else {
      inBatch.add(id);
      usable.push(x);
    }
  }
  if (usable.length === 0) return { accepted: 0, duplicates, rejected, builds: 0 };

  const token = await tryLock(redis);
  if (!token) return 'locked';
  try {
    const fresh = await filterUnseenCombos(redis, usable);
    duplicates += usable.length - fresh.length;
    // 빌드 집계: 아이템이 있고, 경기 상세로 이미 센 판이 아니고, 목록 표본으로도 아직 안 센 것
    const withBuild = usable.filter(hasBuild);
    const unseenGames = new Set(await filterUnseenGames(redis, [...new Set(withBuild.map((x) => String(x.gameId)))]));
    const buildFresh = await filterUnseenSamples(redis, withBuild.filter((x) => unseenGames.has(String(x.gameId))));

    const combo = new Set<ComboSampleIn>(fresh);
    const build = new Set<ComboSampleIn>(buildFresh);
    const items = usable
      .filter((x) => combo.has(x) || build.has(x))
      .map((x) => ({
        s: hasBuild(x) ? sampleOf(2400, patchOf(x.gameVersion), x, classes) : toSample(x),
        build: build.has(x),
        combo: combo.has(x),
      }));
    const due = await queueSamples(redis, items, [...combosSeenCmd(fresh), ...seenCmd(SAMPLE_SEEN_KEY, buildFresh)], now);
    await mergeDue(redis, due, now);
    return { accepted: fresh.length, duplicates, rejected, builds: buildFresh.length };
  } finally {
    await unlock(redis, token).catch(() => {});
  }
}
