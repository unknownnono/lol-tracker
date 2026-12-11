import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/aram/redis', async () => {
  const { FakeRedis } = await import('@/test/fakeRedis');
  return { upstash: new FakeRedis() };
});

import handler from '@/pages/api/app/update';

const KEY = 'test-ingest-key-1234567890';
const SHA = 'ab'.repeat(32);

function call(opts: { key?: string; method?: string }) {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
    setHeader(k: string, v: string) { this.headers[k] = v; },
  };
  const headers: Record<string, string> = { 'x-forwarded-for': `10.2.0.${Math.floor(Math.random() * 250)}` };
  if (opts.key !== undefined) headers['x-ingest-key'] = opts.key;
  return handler({ method: opts.method ?? 'GET', headers, query: {} } as any, res).then(() => res);
}

describe('GET /api/app/update', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubEnv('INGEST_KEY', KEY);
    vi.stubEnv('GH_RELEASES_TOKEN', 'gh-test-token');
    vi.stubEnv('GH_RELEASES_REPO', 'me/releases');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('키가 없거나 틀리면 401, GitHub를 부르지 않음', async () => {
    expect((await call({})).statusCode).toBe(401);
    expect((await call({ key: 'wrong' })).statusCode).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('설정이 없으면 503', async () => {
    vi.stubEnv('GH_RELEASES_TOKEN', '');
    expect((await call({ key: KEY })).statusCode).toBe(503);
  });
  it('최신 릴리스의 exe: 버전, 서명된 주소, 크기, sha256', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ tag_name: 'v0.1.55', assets: [{ name: 'a.blockmap', url: 'x' }, { name: '증강픽 Setup 0.1.55.exe', url: 'https://api.github.com/repos/me/releases/releases/assets/1', size: 123, digest: `sha256:${SHA}` }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/signed?x=1' } }));
    const r = await call({ key: KEY });
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ version: '0.1.55', url: 'https://objects.githubusercontent.com/signed?x=1', size: 123, sha256: SHA });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ redirect: 'manual', headers: { Accept: 'application/octet-stream' } });
    expect(r.headers['Cache-Control']).toBe('no-store');
  });
  it('릴리스가 없으면 404', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    expect((await call({ key: KEY })).statusCode).toBe(404);
  });
  it('GitHub 오류는 503 (토큰 같은 내용은 응답에 안 나감)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"message":"Bad credentials"}', { status: 401 }));
    const r = await call({ key: KEY });
    expect(r.statusCode).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain('credentials');
  });
});
