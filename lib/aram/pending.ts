// 새 표본을 바로 통계에 더하지 않고 작은 대기 목록에 모아 두었다가 몇 시간마다 한꺼번에 더합니다.
// 예전에는 받을 때마다 챔피언·조합 통계(수 MB)를 통째로 읽고 다시 써서 Upstash 무료 전송량(월 10GB)을 다 썼습니다 (2026-12-29 장애).
// 패치마다 따로 모읍니다 (한 번에 읽고 쓰는 크기를 요청 한도 10MB보다 작게).
import { aggKey, applySamples, pruneAgg, type Sample } from './aggregate';
import { applyComboSamples, comboKey, loadCombos, pruneCombo } from './combos';
import type { Cmd, RedisLike } from './redis';
import { PATCHES_KEY, loadAggs, patchScore } from './store';

export const MERGE_EVERY_MS = 3 * 3600_000; // 마지막으로 합친(또는 모으기 시작한) 뒤 이만큼 지나면
export const MERGE_BATCHES = 200; // 이만큼 쌓이면 더 일찍 합침. 한 번에 합치는 양의 상한이기도 함
export const MERGE_MIN_GAP_MS = 30 * 60_000; // 합치기가 실패해도 이보다 자주 다시 하지 않음 (큰 읽기를 되풀이하지 않게)

export const pendingKey = (patch: string) => `aram:pending:${patch}`;
const sinceKey = (patch: string) => `aram:pending:since:${patch}`;

// build: 챔피언 누적값에 셈, combo: 증강 조합에 셈
export interface Pending { s: Sample; build: boolean; combo: boolean }

const pack = ({ s, build, combo }: Pending) => [
  s.queue, s.championId, s.win ? 1 : 0, (build ? 1 : 0) | (combo ? 2 : 0), s.rune, s.spell, s.items, s.boots, s.augments,
];
const unpack = (patch: string, a: any[]): Pending => ({
  s: { patch, queue: a[0], championId: a[1], win: a[2] === 1, rune: a[4], spell: a[5], items: a[6], boots: a[7], augments: a[8] },
  build: (a[3] & 1) !== 0,
  combo: (a[3] & 2) !== 0,
});

// 표본을 대기 목록에 넣고, 같은 묶음으로 '이미 받음' 기록(marks)도 남깁니다 (하나만 되어 빠지거나 두 번 세는 일이 없게).
// 합칠 때가 된 패치를 돌려줍니다.
export async function queueSamples(r: RedisLike, items: Pending[], marks: Cmd[], now: number): Promise<string[]> {
  const byPatch = new Map<string, Pending[]>();
  for (const x of items) byPatch.set(x.s.patch, [...(byPatch.get(x.s.patch) ?? []), x]);
  const patches = [...byPatch.keys()];
  const cmds: Cmd[] = patches.flatMap((p): Cmd[] => [
    ['RPUSH', pendingKey(p), JSON.stringify(byPatch.get(p)!.map(pack))],
    ['SET', sinceKey(p), now, 'NX'],
    ['GET', sinceKey(p)],
  ]);
  if (cmds.length + marks.length === 0) return [];
  const out = await r.tx([...cmds, ...marks]);
  return patches.filter((_, i) => {
    const age = now - Number(out[i * 3 + 2]);
    return age >= MERGE_EVERY_MS || (Number(out[i * 3]) >= MERGE_BATCHES && age >= MERGE_MIN_GAP_MS);
  });
}

// 대기 목록을 통계에 더합니다 (잠금 안에서 부를 것). 통계 저장과 목록 비우기는 한 묶음이라 중간에 실패하면 그대로 남아 다음에 다시 합칩니다.
export async function mergePending(r: RedisLike, patch: string, now: number): Promise<number> {
  await r.cmd(['SET', sinceKey(patch), now]); // 큰 읽기 전에 먼저: 실패해도 MERGE_MIN_GAP_MS 뒤에 다시
  const batches = (await r.cmd<string[]>(['LRANGE', pendingKey(patch), 0, MERGE_BATCHES - 1])) ?? [];
  if (batches.length === 0) return 0;
  const items = batches.flatMap((b) => (JSON.parse(b) as any[][]).map((a) => unpack(patch, a)));
  const builds = items.filter((x) => x.build).map((x) => x.s);
  const comboSamples = items.filter((x) => x.combo).map((x) => x.s);

  const aggs = await loadAggs(r, [...new Set(builds.map((s) => aggKey(s.queue, s.patch, s.championId)))]);
  applySamples(aggs, builds);
  for (const a of aggs.values()) pruneAgg(a);
  const combos = await loadCombos(r, comboSamples.length > 0 ? [comboKey(2400, patch)] : []);
  applyComboSamples(combos, comboSamples);
  for (const c of combos.values()) pruneCombo(c);

  const pairs = [...aggs, ...combos].flatMap(([k, v]) => [k, JSON.stringify(v)]);
  await r.tx([
    ...(pairs.length > 0 ? [['MSET', ...pairs] as Cmd] : []),
    ['ZADD', PATCHES_KEY, patchScore(patch), patch],
    ['LTRIM', pendingKey(patch), batches.length, -1],
  ]);
  return items.length;
}

// 합치기가 실패해도 받은 표본은 이미 대기 목록에 있으므로 수집 요청은 성공으로 처리합니다.
export async function mergeDue(r: RedisLike, patches: string[], now: number): Promise<void> {
  for (const p of patches) {
    try {
      await mergePending(r, p, now);
    } catch (err) {
      console.error('[pending] 합치기 실패, 다음에 다시', p, err);
    }
  }
}
