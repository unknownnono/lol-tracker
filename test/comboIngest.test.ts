import { describe, expect, it } from 'vitest';
import { COMBO_SEEN_KEY, MAX_COMBO_SAMPLES, ingestComboSamples, isValidComboSample, parseComboRequest } from '@/lib/aram/comboIngest';
import { comboKey, loadCombos } from '@/lib/aram/combos';
import { ingestGames } from '@/lib/aram/ingest';
import { FakeRedis } from '@/test/fakeRedis';
import { CLASSES, RABADON, SORC_SHOES, makeIngestGame, makeIngestParticipant } from '@/test/fixtures/makeIngest';
import { mergePending } from '@/lib/aram/pending';
import { aggKey } from '@/lib/aram/aggregate';
import { loadAggs } from '@/lib/aram/store';

const sample = (over: Record<string, unknown> = {}) => ({
  gameId: 1, gameVersion: '16.21.1', gameDuration: 1200, earlySurrender: false, championId: 10, win: true, augments: [1, 2, 3], ...over,
});

describe('조합 표본 검증', () => {
  it('정상 / 잘못된 값', () => {
    expect(isValidComboSample(sample())).toBe(true);
    expect(isValidComboSample(sample({ augments: [1, 2, 3, 4, 5, 6, 7] }))).toBe(false);
    expect(isValidComboSample(sample({ win: 'true' }))).toBe(false);
    expect(isValidComboSample(sample({ gameVersion: 'x' }))).toBe(false);
  });
  it('요청은 1~200개', () => {
    expect(parseComboRequest({ samples: [1] })).toEqual({ samples: [1] });
    expect(parseComboRequest({ samples: [] })).toBeNull();
    expect(parseComboRequest({ samples: Array(MAX_COMBO_SAMPLES + 1).fill(1) })).toBeNull();
  });
});

describe('ingestComboSamples', () => {
  it('조합에 더하고, 같은 판·챔피언은 다시 세지 않음, 짧은 판·증강 1개·오래된 패치는 거부', async () => {
    const r = new FakeRedis();
    const res = await ingestComboSamples(r, '16.21', [
      sample(),
      sample(), // 같은 요청 안 중복
      sample({ gameId: 2, gameDuration: 200 }),
      sample({ gameId: 3, augments: [1, 0] }),
      sample({ gameId: 4, gameVersion: '15.1.1' }),
    ], CLASSES);
    expect(res).toEqual({ accepted: 1, duplicates: 1, rejected: 3, builds: 0 });
    await mergePending(r, '16.21', Date.now());
    const agg = (await loadCombos(r, [comboKey(2400, '16.21')])).get(comboKey(2400, '16.21'))!;
    expect(agg.p).toEqual({ '1-2': [1, 1], '1-3': [1, 1], '2-3': [1, 1] });
    expect(await ingestComboSamples(r, '16.21', [sample()], CLASSES)).toEqual({ accepted: 0, duplicates: 1, rejected: 0, builds: 0 });
  });

  it('경기 상세로 먼저 센 사람은 전적 목록으로 다시 세지 않음 (반대도)', async () => {
    const r = new FakeRedis();
    const p = (championId: number) => makeIngestParticipant({ championId, augments: [1, 2] });
    const game = makeIngestGame({ gameId: 50, queueId: 2400, participants: Array.from({ length: 10 }, (_, i) => p(i + 1)) });
    await ingestGames(r, '16.21', [game], CLASSES);
    const seen = await r.cmd<number[]>(['SMISMEMBER', COMBO_SEEN_KEY, '50:1', '50:10']);
    expect(seen).toEqual([1, 1]);
    const res = await ingestComboSamples(r, '16.21', [sample({ gameId: 50, championId: 1, gameVersion: game.gameVersion })], CLASSES);
    expect(res).toMatchObject({ accepted: 0, duplicates: 1 });
  });
});

describe('전적 목록 표본으로 빌드 집계', () => {
  const withBuild = (over: Record<string, unknown> = {}) =>
    sample({ items: [RABADON, SORC_SHOES, 0, 0, 0, 0, 3340], spell1Id: 32, spell2Id: 4, ...over });
  const champAgg = async (r: FakeRedis, championId: number) => {
    await mergePending(r, '16.21', Date.now());
    return (await loadAggs(r, [aggKey(2400, '16.21', championId)])).get(aggKey(2400, '16.21', championId));
  };

  it('아이템·스펠이 있으면 챔피언 누적값에도 더함 (없으면 조합만)', async () => {
    const r = new FakeRedis();
    const res = await ingestComboSamples(r, '16.21', [withBuild(), sample({ gameId: 2, championId: 11 })], CLASSES);
    expect(res).toMatchObject({ accepted: 2, builds: 1 });
    const a = (await champAgg(r, 10))!;
    expect(a).toMatchObject({ g: 1, w: 1, s: { '4-32': [1, 1] }, i: { [RABADON]: [1, 1] }, b: { [SORC_SHOES]: [1, 1] }, a: { '1': [1, 1] } });
    expect(await champAgg(r, 11)).toBeUndefined();
    // 같은 표본을 다시 보내도 다시 세지 않음
    expect(await ingestComboSamples(r, '16.21', [withBuild()], CLASSES)).toMatchObject({ builds: 0 });
    expect((await champAgg(r, 10))!.g).toBe(1);
  });

  it('예전에 조합만 보낸 표본도 아이템과 함께 다시 오면 빌드에는 셈', async () => {
    const r = new FakeRedis();
    await ingestComboSamples(r, '16.21', [sample()], CLASSES);
    expect(await ingestComboSamples(r, '16.21', [withBuild()], CLASSES)).toMatchObject({ accepted: 0, duplicates: 1, builds: 1 });
    expect((await champAgg(r, 10))!.g).toBe(1);
  });

  it('경기 상세로 먼저 센 판은 목록 표본으로 다시 세지 않음', async () => {
    const r = new FakeRedis();
    const game = makeIngestGame({ gameId: 60 });
    await ingestGames(r, '16.21', [game], CLASSES);
    expect(await ingestComboSamples(r, '16.21', [withBuild({ gameId: 60, championId: 1, gameVersion: game.gameVersion })], CLASSES)).toMatchObject({ builds: 0 });
    expect((await champAgg(r, 1))!.g).toBe(1);
  });

  it('목록 표본으로 먼저 센 사람은 경기 상세에서 빼고 나머지만 셈', async () => {
    const r = new FakeRedis();
    const game = makeIngestGame({ gameId: 70 });
    await ingestComboSamples(r, '16.21', [withBuild({ gameId: 70, championId: 1, gameVersion: game.gameVersion })], CLASSES);
    await ingestGames(r, '16.21', [game], CLASSES);
    expect((await champAgg(r, 1))!.g).toBe(1);
    expect((await champAgg(r, 2))!.g).toBe(1);
  });

  it('아이템 칸이 7개가 아니면 거부', () => {
    expect(isValidComboSample(withBuild({ items: [1, 2] }))).toBe(false);
    expect(isValidComboSample(withBuild())).toBe(true);
  });
});
