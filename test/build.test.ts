import { describe, expect, it } from 'vitest';
import { emptyAgg, type ChampAgg } from '@/lib/aram/aggregate';
import { computeBuild, mergeAggs, topStats } from '@/lib/aram/build';

function agg(g: number, w: number, extra: Partial<ChampAgg> = {}): ChampAgg {
  return { ...emptyAgg(), g, w, ...extra };
}

describe('topStats', () => {
  it('5판 미만 제외, 판수 내림차순, 비율 계산', () => {
    const out = topStats({ a: [10, 6], b: [4, 4], c: [20, 5] }, 40, 3);
    expect(out).toEqual([
      { key: 'c', games: 20, winRate: 0.25, pickRate: 0.5 },
      { key: 'a', games: 10, winRate: 0.6, pickRate: 0.25 },
    ]);
  });
  it('판수가 같으면 승률 높은 순', () => {
    expect(topStats({ x: [10, 3], y: [10, 7] }, 20, 2).map((s) => s.key)).toEqual(['y', 'x']);
  });
});

describe('mergeAggs', () => {
  it('항목별로 더한다', () => {
    const m = mergeAggs(agg(10, 5, { r: { k: [10, 5] } }), agg(4, 1, { r: { k: [2, 1], j: [2, 0] } }));
    expect(m.g).toBe(14);
    expect(m.w).toBe(6);
    expect(m.r).toEqual({ k: [12, 6], j: [2, 0] });
  });
});

describe('computeBuild', () => {
  const base = { championId: 1, queue: 450 as const, patch: '16.21', prevPatch: '16.20' };

  it('데이터가 없으면 sampleSize 0', () => {
    const b = computeBuild({ ...base, patch: null, prevPatch: null, current: null, prev: null });
    expect(b).toMatchObject({ patch: '', sampleSize: 0, lowSample: true, runes: [], augments: [] });
  });

  it('현재 패치가 30판 미만이면 이전 패치와 합친다', () => {
    const b = computeBuild({ ...base, current: agg(10, 5, { s: { '4-32': [10, 5] } }), prev: agg(50, 25, { s: { '4-32': [50, 25] } }) });
    expect(b.sampleSize).toBe(60);
    expect(b.mergedPatches).toEqual(['16.20']);
    expect(b.lowSample).toBe(false);
    expect(b.spells[0]).toEqual({ key: '4-32', games: 60, winRate: 0.5, pickRate: 1 });
  });

  it('이전 패치가 없으면 합치지 않고 lowSample', () => {
    const b = computeBuild({ ...base, prevPatch: null, current: agg(10, 5), prev: null });
    expect(b).toMatchObject({ sampleSize: 10, lowSample: true, mergedPatches: [] });
  });

  it('30판 이상이면 이전 패치를 쓰지 않는다', () => {
    const b = computeBuild({ ...base, current: agg(30, 15), prev: agg(100, 50) });
    expect(b).toMatchObject({ sampleSize: 30, mergedPatches: [] });
  });

  it('증강은 Mayhem(2400)에서만', () => {
    const a = { '7': [40, 20] as [number, number] };
    expect(computeBuild({ ...base, current: agg(40, 20, { a }), prev: null }).augments).toEqual([]);
    expect(computeBuild({ ...base, queue: 2400, current: agg(40, 20, { a }), prev: null }).augments).toHaveLength(1);
  });
});

describe('이번 패치 변화', () => {
  const base = { championId: 1, queue: 2400 as const, patch: '16.22', prevPatch: '16.21' };
  const cur = { '7': [40, 28] as [number, number] };
  const old = { '7': [60, 24] as [number, number] };
  it('두 패치 모두 표본이 충분하면 패치별 증강 성적을 따로', () => {
    const b = computeBuild({ ...base, current: agg(40, 20, { a: cur }), prev: agg(60, 30, { a: old }) });
    expect(b.patchChange).toMatchObject({ patch: '16.22', prevPatch: '16.21', current: [{ key: '7', winRate: 0.7 }], prev: [{ key: '7', winRate: 0.4 }] });
  });
  it('한쪽이라도 적거나 일반 칼바람이면 없음', () => {
    expect(computeBuild({ ...base, current: agg(10, 5, { a: cur }), prev: agg(60, 30, { a: old }) }).patchChange).toBeUndefined();
    expect(computeBuild({ ...base, queue: 450, current: agg(40, 20, { a: cur }), prev: agg(60, 30, { a: old }) }).patchChange).toBeUndefined();
  });
});

describe('챔피언 증강 목록', () => {
  it('상위 10개로 자르지 않고 5판 이상이면 전부', () => {
    const a: Record<string, [number, number]> = {};
    for (let i = 1; i <= 25; i++) a[String(i)] = [5 + i, 3];
    a['99'] = [4, 2]; // 5판 미만은 제외
    const b = computeBuild({ championId: 1, queue: 2400, patch: '16.22', prevPatch: '16.21', current: agg(400, 200, { a }), prev: null });
    expect(b.augments).toHaveLength(25);
  });
});
