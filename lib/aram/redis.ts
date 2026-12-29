// 통계 기능이 쓰는 Redis 접근 인터페이스. 테스트에서는 FakeRedis로 바꿔 끼웁니다.
import { kvCommand, kvPipeline, kvTransaction } from '@/lib/kv';

export type Cmd = (string | number)[];

export interface RedisLike {
  cmd<T = unknown>(args: Cmd): Promise<T>;
  pipe(cmds: Cmd[]): Promise<unknown[]>;
  tx(cmds: Cmd[]): Promise<unknown[]>; // 전부 되거나 전부 안 됨 (MULTI/EXEC)
}

export const upstash: RedisLike = {
  cmd: kvCommand,
  pipe: kvPipeline,
  tx: kvTransaction,
};
