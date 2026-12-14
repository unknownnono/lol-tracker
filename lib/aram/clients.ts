// 수집에 참여하는 PC 현황: 앱마다 무작위 번호(설치 ID)를 보내면 마지막으로 보낸 시각·버전·오늘 새로 더한 양만 기록.
// 이름·계정·IP는 저장하지 않음. 기록은 7일(오늘 양은 3일) 지나면 사라짐.
import type { RedisLike } from './redis';

const INDEX = 'aram:clients'; // 정렬 집합: 설치 ID → 마지막으로 보낸 시각
const LAST_TTL = 7 * 86400;
const DAY_TTL = 3 * 86400;
const LIST_MAX = 20;
export const CLIENT_ACTIVE_MS = 7 * 86400_000;

export type ClientKind = 'games' | 'samples';
export interface ClientInfo {
  id: string; // 설치 ID 앞 8자리 (앱이 자기 것과 비교)
  lastAt: number;
  version: string | null;
  today: { games: number; samples: number };
}

export function parseInstallId(v: unknown): string | null {
  return typeof v === 'string' && /^[a-f0-9]{32}$/.test(v) ? v : null;
}
const parseVersion = (v: unknown): string | null => (typeof v === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(v) ? v : null);

// 한국 날짜 (자정 기준으로 '오늘')
export const kstDay = (now: number) => new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
const dayKey = (id: string, day: string, kind: ClientKind) => `aram:client:${id}:${day}:${kind}`;

export async function recordClient(redis: RedisLike, rawId: unknown, rawVersion: unknown, kind: ClientKind, accepted: number, now: number): Promise<void> {
  const id = parseInstallId(rawId);
  if (!id) return;
  const version = parseVersion(rawVersion);
  const day = dayKey(id, kstDay(now), kind);
  await redis.pipe([
    ['ZADD', INDEX, now, id],
    ['SET', `aram:client:${id}:last`, now, 'EX', LAST_TTL],
    ...(version ? [['SET', `aram:client:${id}:ver`, version, 'EX', LAST_TTL]] : []),
    ['INCRBY', day, Math.max(0, Math.floor(accepted))],
    ['EXPIRE', day, DAY_TTL],
  ]);
}

export async function getClients(redis: RedisLike, now: number): Promise<ClientInfo[]> {
  const ids = ((await redis.cmd<string[]>(['ZREVRANGE', INDEX, 0, LIST_MAX - 1])) ?? []).filter((id) => parseInstallId(id));
  if (ids.length === 0) return [];
  const day = kstDay(now);
  const keys = ids.flatMap((id) => [`aram:client:${id}:last`, `aram:client:${id}:ver`, dayKey(id, day, 'games'), dayKey(id, day, 'samples')]);
  const vals = (await redis.cmd<(string | null)[]>(['MGET', ...keys])) ?? [];
  const num = (v: string | null | undefined) => (v ? Number(v) || 0 : 0);
  return ids
    .map((id, i) => ({
      id: id.slice(0, 8),
      lastAt: num(vals[i * 4]),
      version: vals[i * 4 + 1] ?? null,
      today: { games: num(vals[i * 4 + 2]), samples: num(vals[i * 4 + 3]) },
    }))
    .filter((c) => c.lastAt > 0 && now - c.lastAt < CLIENT_ACTIVE_MS);
}

// 기록 실패가 수집을 막으면 안 됨
export async function recordClientSafe(...args: Parameters<typeof recordClient>): Promise<void> {
  try {
    await recordClient(...args);
  } catch (err) {
    console.error('[clients]', err);
  }
}
