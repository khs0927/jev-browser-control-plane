# GPT Router → Oracle n8n GLiNER2-PII / 비밀정보 스캐너

이 브랜치는 기존 GPT Router MCP에 **oracle_pii_scan** 도구를 추가합니다. Cloudflare Worker가 Oracle n8n의 인증된 `security_scan` 웹훅을 호출합니다. 일반 브라우저/도면 도구의 자동 차단을 바꾸는 배포는 포함하지 않습니다.

## 비밀정보 등록

Cloudflare Worker에서 다음 값을 환경별로 설정합니다.

- `ORCH_SECURITY_ENABLED=true` (변수; 인증 연결 및 가상 입력 시험 확인 후)
- `ORCH_SECURITY_URL` (기존 Oracle n8n의 HTTPS 웹훅 전체 URL; `/orch/v1/dispatch`로 끝남, 비밀)
- `ORCH_SECURITY_API_KEY` (Cloudflare Secrets; Oracle `X-ORCH-API-KEY` 헤더 값)

**실제 API 키·쿠키·세션 값은 PR/커밋/채팅/로그에 저장하지 않습니다.** NVIDIA NIM 시험용 API에는 입력하지 마세요.

설정 후 ChatGPT 또는 다른 GPT Router MCP 클라이언트에서 `oracle_pii_scan({"text":"검사할 문구"})` 호출. 응답은 허용 또는 차단의 **메타데이터만** 포함하고 원문을 반환하지 않습니다.

## 제한

- 이 플러그인 도구는 명시적으로 호출되는 보조 검사입니다. 모든 모델 호출을 강제로 가로채는 자동 프록시는 아닙니다.
- Oracle n8n 서버의 탐지는 현재 정규식 기반입니다. 알 수 없는 신규 토큰을 100% 발견하지 못할 수 있습니다.
- NVIDIA GLiNER2 NIM 실제 호출에는 n8n에 NVIDIA 전용 Bearer 인증정보를 별도 등록해야 합니다. 이 모델은 시험용 API 입력 기록 정책 때문에 합성 데이터에만 사용하도록 제한합니다.
- 미설정·타임아웃·잘못된 응답·HTTP 403은 모두 fail-closed. 외부 도구가 검사 오류를 무시하고 원문을 전송하면 이 정책으로 막을 수 없습니다.
- `main` 병합 및 Cloudflare 운영 배포는 별도 승인·검증 후에 수행합니다.

## 테스트

```bash
cd mobile-work-gateway/gateway
npm ci
npm run check
node --import tsx --test tests/oracle-pii.test.ts
```
