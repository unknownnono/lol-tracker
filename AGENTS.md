# 에이전트 안내 (Codex·Claude 공통)

작업 전에 반드시 `C:\Users\Administrator\projects\lol-tracker-desktop\HANDOFF.md`를 읽을 것 (앱·서버 공통 인계 자료).

- 설명·보고는 한국어. 비밀 값(.env.local, RIOT_API_KEY, Upstash, INGEST_KEY, GH_RELEASES_TOKEN) 출력·커밋 금지.
- `git push origin main` = Vercel 배포. 사용자 확인 후에만.
- 앱과 같이 바뀌는 변경은 서버 먼저 배포, 새 응답 필드는 앱에서 optional로.
- 끝나면 `npm test`, `npx tsc --noEmit` 통과 후 커밋하고 HANDOFF.md 작업 기록에 한 줄.
