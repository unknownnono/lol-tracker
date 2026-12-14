import { describe, expect, it } from 'vitest';
import { getClients, kstDay, parseInstallId, recordClient } from '@/lib/aram/clients';
import { FakeRedis } from './fakeRedis';

const A = 'a'.repeat(32);
const B = '0123456789abcdef'.repeat(2);
const NOW = Date.UTC(2026, 11, 14, 8, 0, 0); // 한국 17시

describe('수집 PC 현황', () => {
  it('설치 ID는 32자리 16진수만', () => {
    expect(parseInstallId(A)).toBe(A);
    expect(parseInstallId('xyz')).toBeNull();
    expect(parseInstallId(A.toUpperCase())).toBeNull();
    expect(parseInstallId(undefined)).toBeNull();
  });

  it('한국 날짜', () => {
    expect(kstDay(Date.UTC(2026, 11, 13, 15, 30))).toBe('2026-12-14'); // 한국 0:30
  });

  it('PC별 마지막 시각·버전·오늘 양, 최근 것 먼저', async () => {
    const r = new FakeRedis();
    await recordClient(r, A, '0.1.61', 'games', 3, NOW - 60_000);
    await recordClient(r, A, '0.1.61', 'samples', 15, NOW - 30_000);
    await recordClient(r, B, '0.1.60', 'samples', 7, NOW - 10_000);
    await recordClient(r, 'bad', '0.1.61', 'games', 9, NOW); // 무시
    const list = await getClients(r, NOW);
    expect(list).toEqual([
      { id: B.slice(0, 8), lastAt: NOW - 10_000, version: '0.1.60', today: { games: 0, samples: 7 } },
      { id: A.slice(0, 8), lastAt: NOW - 30_000, version: '0.1.61', today: { games: 3, samples: 15 } },
    ]);
  });

  it('버전이 이상하면 저장 안 함, 7일 넘은 PC는 빠짐', async () => {
    const r = new FakeRedis();
    await recordClient(r, A, 'evil<script>', 'games', 1, NOW - 8 * 86400_000);
    await recordClient(r, B, 'x', 'games', 1, NOW);
    const list = await getClients(r, NOW);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: B.slice(0, 8), version: null });
  });
});
