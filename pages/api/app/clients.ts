import type { NextApiRequest, NextApiResponse } from 'next';
import { getClients } from '@/lib/aram/clients';
import { keyMatches, overIpLimit } from '@/lib/aram/ingestAuth';
import { upstash } from '@/lib/aram/redis';

// GET /api/app/clients — 최근 7일 안에 수집을 보낸 PC 목록 (수집 키 필요)
// 응답: { clients: [{ id(설치 ID 앞 8자리), lastAt, version, today: { games, samples } }] }
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: '허용되지 않는 메서드입니다.' });
  }
  const serverKey = process.env.INGEST_KEY;
  if (!serverKey) return res.status(503).json({ error: '수집 기능이 설정되지 않았습니다.' });
  if (!keyMatches(req.headers['x-ingest-key'], serverKey)) return res.status(401).json({ error: '인증에 실패했습니다.' });
  try {
    if (await overIpLimit(req, 'clients', 20)) return res.status(429).json({ error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', retryAfter: 60 });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ clients: await getClients(upstash, Date.now()) });
  } catch (err) {
    console.error('[clients]', err);
    return res.status(503).json({ error: '통계 저장소에 연결할 수 없습니다.' });
  }
}
