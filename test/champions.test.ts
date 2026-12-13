import { describe, expect, it } from 'vitest';
import { aggKey, emptyAgg } from '@/lib/aram/aggregate';
import { championTier, computeAugmentOverall, computeChampionTiers, computeMovers, getChampionTiers } from '@/lib/aram/champions';
import { registerPatches, saveAggs } from '@/lib/aram/store';
import { FakeRedis } from '@/test/fakeRedis';

describe('챔피언 티어', () => {
  it('평균 대비 %p 기준', () => {
    expect(championTier(3.2)).toBe('S');
    expect(championTier(1)).toBe('A');
    expect(championTier(0)).toBe('B');
    expect(championTier(-2)).toBe('C');
    expect(championTier(-4)).toBe('D');
  });

  it('보정 승률순, 픽률은 경기 수 대비, 판수 적은 챔피언은 평균 쪽으로', () => {
    const t = computeChampionTiers(
      new Map([
        [1, { g: 400, w: 240 }], // 60%
        [2, { g: 400, w: 200 }], // 50%
        [3, { g: 2, w: 2 }], // 100%지만 2판
        [4, { g: 0, w: 0 }],
      ]),
    );
    expect(t.map((c) => c.championId)).toEqual([1, 3, 2]);
    expect(t[0]).toMatchObject({ winRate: 0.6, tier: 'S', pickRate: round(400 / 80.2) });
    expect(t.find((c) => c.championId === 3)!.tier).not.toBe('S'); // 2판 100%여도 최고 등급은 아님
  });

  it('빈 데이터', () => expect(computeChampionTiers(new Map())).toEqual([]));
});
const round = (x: number) => Math.round(x * 10000) / 10000;

describe('getChampionTiers', () => {
  it('최신·직전 패치를 합쳐서', async () => {
    const r = new FakeRedis();
    await registerPatches(r, ['16.20', '16.21']);
    await saveAggs(r, new Map([
      [aggKey(2400, '16.21', 1), { ...emptyAgg(), g: 10, w: 6 }],
      [aggKey(2400, '16.20', 1), { ...emptyAgg(), g: 10, w: 4 }],
      [aggKey(2400, '16.21', 2), { ...emptyAgg(), g: 20, w: 10 }],
    ]));
    const t = await getChampionTiers([1, 2, 3], 2400, r);
    expect(t.patches).toEqual(['16.21', '16.20']);
    expect(t.games).toBe(4);
    expect(t.champions.map((c) => [c.championId, c.games])).toEqual([[1, 20], [2, 20]]);
  });
  it('패치가 없으면 빈 응답', async () => {
    expect(await getChampionTiers([1], 2400, new FakeRedis())).toEqual({ queue: 2400, patches: [], games: 0, champions: [] });
  });
});

describe('패치 변화 (전체)', () => {
  it('두 패치 모두 표본이 충분한 것만, 승률 차이 큰 순으로 오른 것·내린 것', () => {
    const cur = new Map([
      [1, { g: 100, w: 60 }], // 50% → 60% (+10)
      [2, { g: 100, w: 45 }], // 50% → 45% (-5)
      [3, { g: 10, w: 9 }], // 표본 부족
      [4, { g: 100, w: 50 }], // 변화 거의 없음
    ]);
    const prev = new Map([
      [1, { g: 100, w: 50 }],
      [2, { g: 100, w: 50 }],
      [3, { g: 100, w: 10 }],
      [4, { g: 100, w: 50 }],
    ]);
    const m = computeMovers(cur, prev, 50);
    expect(m.up).toEqual([{ id: 1, games: 100, winRate: 0.6, prevWinRate: 0.5, change: 10 }]);
    expect(m.down.map((x) => [x.id, x.change])).toEqual([[2, -5]]);
  });

  it('getChampionTiers가 챔피언·증강 패치 변화를 같이 줌', async () => {
    const r = new FakeRedis();
    await registerPatches(r, ['16.20', '16.21']);
    await saveAggs(r, new Map([
      [aggKey(2400, '16.21', 1), { ...emptyAgg(), g: 200, w: 140, a: { '7': [200, 140] } }],
      [aggKey(2400, '16.20', 1), { ...emptyAgg(), g: 200, w: 100, a: { '7': [200, 100] } }],
    ]));
    const t = await getChampionTiers([1], 2400, r);
    expect(t.patchChange).toMatchObject({ patch: '16.21', prevPatch: '16.20' });
    expect(t.patchChange!.champions.up[0]).toMatchObject({ id: 1, change: 20 });
    expect(t.patchChange!.augments.up[0]).toMatchObject({ id: 7, change: 20 });
  });
});

describe('전체 증강 티어 (모든 챔피언 합)', () => {
  it('판수 많은 증강만, 픽률은 전체 표본 대비, 잘 맞는 챔피언은 그 증강 표본이 충분한 것 중 승률순', () => {
    const per = new Map<number, Record<string, [number, number]>>([
      [1, { '7': [40, 30], '8': [5, 1] }],
      [2, { '7': [20, 8] }],
      [3, { '7': [10, 9] }], // 표본 부족 → 잘 맞는 챔피언에서 빠짐
    ]);
    const list = computeAugmentOverall(per, 200, { minGames: 30, bestMinGames: 15 });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ key: '7', games: 70, winRate: round(47 / 70), pickRate: round(70 / 200) });
    expect(list[0].best.map((b) => b.championId)).toEqual([1, 2]);
  });

  it('getChampionTiers가 증강 목록을 같이 줌 (패치가 하나여도)', async () => {
    const r = new FakeRedis();
    await registerPatches(r, ['16.21']);
    await saveAggs(r, new Map([[aggKey(2400, '16.21', 1), { ...emptyAgg(), g: 100, w: 60, a: { '7': [100, 60] } }]]));
    const t = await getChampionTiers([1], 2400, r);
    expect(t.augments?.[0]).toMatchObject({ key: '7', games: 100 });
  });
});
