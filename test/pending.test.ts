import { describe, expect, it, vi } from 'vitest';
import { aggKey, applySamples, samplesFromIngest, type ChampAgg } from '@/lib/aram/aggregate';
import { ingestComboSamples } from '@/lib/aram/comboIngest';
import { applyComboSamples, comboKey, loadCombos, type ComboAgg } from '@/lib/aram/combos';
import { ingestGames } from '@/lib/aram/ingest';
import { MERGE_BATCHES, MERGE_EVERY_MS, MERGE_MIN_GAP_MS, mergePending, pendingKey } from '@/lib/aram/pending';
import { latestPatches, loadAggs } from '@/lib/aram/store';
import { FakeRedis } from '@/test/fakeRedis';
import { CLASSES, makeIngestGame, makeIngestParticipant } from '@/test/fixtures/makeIngest';

const T0 = 1_800_000_000_000;
const P = '16.21';
const KEY = aggKey(2400, P, 1);
const games = async (r: FakeRedis) => (await loadAggs(r, [KEY])).get(KEY)?.g ?? 0;
const send = (r: FakeRedis, gameId: number, now: number) => ingestGames(r, P, [makeIngestGame({ gameId })], CLASSES, now);
const heavyReads = (r: FakeRedis) => r.log.filter((c) => c[0] === 'MGET').length;

describe('대기 목록', () => {
  it('받을 때는 통계를 읽지 않고, 3시간이 지나면 한꺼번에 더함', async () => {
    const r = new FakeRedis();
    for (let i = 0; i < 10; i++) await send(r, i + 1, T0 + i * 60_000);
    expect(heavyReads(r)).toBe(0);
    expect(await games(r)).toBe(0);
    expect(await send(r, 11, T0 + MERGE_EVERY_MS)).toEqual({ accepted: 1, duplicates: 0, rejected: 0 });
    expect(await games(r)).toBe(11);
    expect(r.lists.get(pendingKey(P))).toEqual([]);
    expect(await latestPatches(r, 1)).toEqual([P]);
    // 합친 직후에는 다시 3시간 모음
    await send(r, 12, T0 + MERGE_EVERY_MS + 60_000);
    expect(await games(r)).toBe(11);
    await send(r, 13, T0 + 2 * MERGE_EVERY_MS);
    expect(await games(r)).toBe(13);
  });

  it('많이 쌓이면 3시간 전에도 합침 (30분보다 자주는 아님)', async () => {
    const r = new FakeRedis();
    for (let i = 1; i <= MERGE_BATCHES; i++) await send(r, i, T0);
    expect(await games(r)).toBe(0);
    await send(r, 999, T0 + MERGE_MIN_GAP_MS);
    expect(await games(r)).toBe(MERGE_BATCHES); // 한 번에 합치는 상한. 나머지 1개는 다음에
    expect(r.lists.get(pendingKey(P))).toHaveLength(1);
  });

  it('결과가 바로 더한 것과 같음 (경기 상세 + 전적 목록 표본, 여러 패치)', async () => {
    const r = new FakeRedis();
    const pt = (i: number, g: number) => makeIngestParticipant({ championId: ((g * 3 + i) % 40) + 1, win: (i + g) % 2 === 0, augments: [1 + (g % 7), 10 + (i % 5), 20 + ((g + i) % 6)] });
    const list = Array.from({ length: 60 }, (_, g) =>
      makeIngestGame({ gameId: g + 1, gameVersion: g % 3 ? '16.21.1' : '16.20.1', participants: Array.from({ length: 10 }, (_, i) => pt(i, g)) }));
    for (let i = 0; i < 40; i += 8) await ingestGames(r, P, list.slice(i, i + 8), CLASSES, T0);
    const rows = list.slice(40).flatMap((g) => g.participants.map((p) => ({ ...p, gameId: g.gameId, gameVersion: g.gameVersion, gameDuration: 1100, earlySurrender: false })));
    await ingestComboSamples(r, P, rows, CLASSES, T0);
    for (const p of ['16.20', '16.21']) await mergePending(r, p, T0);

    const aggs = new Map<string, ChampAgg>();
    const combos = new Map<string, ComboAgg>();
    const direct = list.flatMap((g) => samplesFromIngest(g, CLASSES)).map((s, i) => (i < 400 ? s : { ...s, rune: null })); // 목록 표본에는 룬이 없음
    applySamples(aggs, direct);
    applyComboSamples(combos, direct);
    expect(await loadAggs(r, [...aggs.keys()])).toEqual(aggs);
    expect(await loadCombos(r, [comboKey(2400, '16.20'), comboKey(2400, '16.21')])).toEqual(combos);
  });

  it('합치다가 저장이 실패해도 수집은 성공, 표본은 남아 있다가 한 번만 더해짐, 바로 다시 하지 않음', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken: string | null = null;
    class Flaky extends FakeRedis {
      async cmd<T = unknown>(args: (string | number)[]): Promise<T> {
        if (args[0] === broken) throw new Error('Upstash 명령 실패 (500)');
        return super.cmd<T>(args);
      }
    }
    for (const at of ['MGET', 'MSET', 'LTRIM']) {
      const r = new Flaky();
      broken = null;
      await send(r, 1, T0);
      broken = at;
      expect(await send(r, 2, T0 + MERGE_EVERY_MS)).toMatchObject({ accepted: 1 });
      const reads = heavyReads(r);
      await send(r, 3, T0 + MERGE_EVERY_MS + 60_000);
      expect(heavyReads(r)).toBe(reads);
      broken = null;
      expect(await games(r)).toBe(0);
      await send(r, 4, T0 + 2 * MERGE_EVERY_MS);
      expect(await games(r)).toBe(4);
    }
    vi.restoreAllMocks();
  });
});

describe('Upstash 장애 때', () => {
  it('요청 제한은 프로세스 안에서 세고, 오류를 내지 않음', async () => {
    vi.resetModules();
    vi.doMock('@/lib/aram/redis', () => ({ upstash: { pipe: async () => { throw new Error('403'); } } }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { overIpLimit } = await import('@/lib/aram/ingestAuth');
    const req = (ip: string) => ({ headers: { 'x-forwarded-for': ip } }) as any;
    vi.useFakeTimers({ now: T0 });
    expect([await overIpLimit(req('1.1.1.1'), 't', 2), await overIpLimit(req('1.1.1.1'), 't', 2), await overIpLimit(req('1.1.1.1'), 't', 2), await overIpLimit(req('2.2.2.2'), 't', 2)]).toEqual([false, false, true, false]);
    vi.useRealTimers();
    vi.doUnmock('@/lib/aram/redis');
    vi.restoreAllMocks();
  });
});
