import type { NextApiRequest, NextApiResponse } from 'next';
import { keyMatches, overIpLimit } from '@/lib/aram/ingestAuth';

// GET /api/app/update — 증강픽 앱 최신 버전 (수집 키 필요)
// 설치 파일은 비공개 GitHub 저장소(GH_RELEASES_REPO)의 최신 릴리스에 있고, 서버가 GH_RELEASES_TOKEN(읽기 전용)으로
// 몇 분만 열리는 다운로드 주소를 받아 넘겨줌. 저장소와 토큰은 앱에 들어가지 않음.
// 응답: { version, url, size, sha256 } (sha256은 GitHub가 주면, 아니면 null)

const GH = 'https://api.github.com';
const ghHeaders = (token: string, accept = 'application/vnd.github+json') => ({
  Authorization: `Bearer ${token}`,
  Accept: accept,
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'lol-tracker-update',
});

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: '허용되지 않는 메서드입니다.' });
  }
  const serverKey = process.env.INGEST_KEY;
  const token = process.env.GH_RELEASES_TOKEN;
  const repo = process.env.GH_RELEASES_REPO;
  if (!serverKey || !token || !repo) return res.status(503).json({ error: '업데이트 기능이 설정되지 않았습니다.' });
  if (!keyMatches(req.headers['x-ingest-key'], serverKey)) return res.status(401).json({ error: '인증에 실패했습니다.' });
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return res.status(503).json({ error: '업데이트 기능이 설정되지 않았습니다.' });

  try {
    if (await overIpLimit(req, 'app-update', 20)) return res.status(429).json({ error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', retryAfter: 60 });
    const rel = await fetch(`${GH}/repos/${repo}/releases/latest`, { headers: ghHeaders(token) });
    if (rel.status === 404) return res.status(404).json({ error: '배포된 버전이 없습니다.' });
    if (!rel.ok) throw new Error(`GitHub 릴리스 ${rel.status}`);
    const r: any = await rel.json();
    const version = String(r?.tag_name ?? '').replace(/^v/, '');
    const asset = (r?.assets ?? []).find((a: any) => typeof a?.name === 'string' && /\.exe$/i.test(a.name));
    if (!/^\d+\.\d+\.\d+$/.test(version) || !asset?.url) return res.status(404).json({ error: '배포된 버전이 없습니다.' });

    // 비공개 저장소 파일: API 주소를 octet-stream으로 부르면 몇 분짜리 서명된 다운로드 주소로 넘겨줌
    const dl = await fetch(asset.url, { headers: ghHeaders(token, 'application/octet-stream'), redirect: 'manual' });
    const url = dl.headers.get('location');
    if (!url || !url.startsWith('https://')) throw new Error(`GitHub 파일 주소 ${dl.status}`);
    const digest = typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(asset.digest) ? asset.digest.slice(7).toLowerCase() : null;
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ version, url, size: Number(asset.size) || 0, sha256: digest });
  } catch (err) {
    console.error(err);
    return res.status(503).json({ error: '업데이트 정보를 받지 못했습니다. 잠시 후 다시 시도하세요.' });
  }
}
