# Runtime Behavior (K8s 기준)

이 문서는 현재 배포 설정 기준으로 모니터가 어떤 주기로 수집/분석/발송하는지,
중복 방지와 차단 대응을 어떻게 처리하는지 설명합니다.

## 1) 실행 주기와 수집 범위

- 운영 폴링 대기: `REQUEST_INTERVAL_MS=300000`, `REQUEST_INTERVAL_JITTER_MS=60000` (5분 ±1분)
- 수집 완료 후 매번 4~6분에서 균등하게 선택해 대기하며, 평균 대기는 5분입니다.
  수집 시작 간격에는 수집에 걸린 시간도 더해집니다. `monitor.poll.scheduled.waitMs`에서 실제 대기를 확인합니다.
  차단 시에는 랜덤 대기 대신 기존 차단 쿨다운을 적용합니다.
- 첫 실행(시작 직후):
  - `STARTUP_MAX_PAGES_PER_POLL=8`
  - `STARTUP_MAX_ITEMS_PER_POLL=120`
- 이후 주기 실행:
  - `MAX_PAGES_PER_POLL=1`
  - `MAX_ITEMS_PER_POLL=30`

즉, 시작 직후에는 넓게 훑고(부트스트랩), 정상 운영 구간에서는 가볍고 빠르게 반응하도록 동작합니다.

## 2) 처리 파이프라인

1. Playwright로 FMKorea 목록 페이지를 수집
2. Cheerio로 게시글/링크/시간 파싱
3. 키워드(`ALERT_KEYWORDS`) 매칭
4. Redis 상태키를 기준으로 신규 여부 확인
6. Slack/Telegram webhook 발송

## 3) 중복 방지

- 저장소: Redis (`USE_REDIS_STATE=true`)
- 키 prefix: `REDIS_KEY_PREFIX=hotdeal:seen:`
- TTL: `REDIS_TTL_SECONDS=604800` (7일)

중복 방지 방식은 `claim -> send -> keep/unclaim` 구조입니다.

- 성공적으로 1개 이상 채널 전송되면 key 유지
- 전송 예외/전송 대상 없음/전체 실패면 `unclaim`으로 key 해제 후 다음 루프 재시도

## 4) HA와 Leader Election

- Kubernetes Lease 기반 리더 선출 사용
- `LEADER_ELECTION_ENABLED=true`
- `LEADER_ELECTION_LEASE_NAME=fmkorea-hotdeal-monitor`
- `LEADER_ELECTION_LEASE_DURATION_SECONDS=30`
- `LEADER_ELECTION_RENEW_INTERVAL_MS=10000`

여러 Pod가 떠도 리더만 폴링 루프를 실행합니다.
리더 장애 시 lease 만료 후 다른 Pod가 승계합니다.

필요 RBAC은 배포 저장소(`idoyo7/montstrap`)의 `hub/hotdeal/manifests/rbac.yaml`에 포함되어 있습니다.

## 5) 차단(anti-bot) 대응

다음 조합으로 차단 페이지 대응력을 높입니다.

- 모바일/데스크톱 미러 URL 후보 자동 시도
- `ddosCheckOnly=1` 후보 URL 추가 시도
- User-Agent 고정: 모바일 Playwright는 Pixel 7(Android Chrome) 프리셋의 Chrome 버전을 실행 브라우저에 맞춤. HTTP/데스크톱은 `USER_AGENT` 사용
- `PLAYWRIGHT_MOBILE=true`(기본): 모바일 UA·화면·배율·터치 설정을 함께 적용, 계정 로그인 없음
- `PLAYWRIGHT_PERSIST_COOKIES=true`(기본): 기기 설정·UA별 컨텍스트를 재사용해 쿠키·localStorage·IndexedDB·HTTP 캐시를 유지. 차단 응답의 쿠키 갱신/삭제도 반영
- 완료한 탭은 매 요청 닫으며, `sessionStorage`는 유지하지 않음. 브라우저 교체(기본 24시간)·장애·프로세스 재시작 시 컨텍스트 초기화. `false`면 매 요청 컨텍스트까지 종료
- Playwright context에서 locale/timezone/header 적용
- `PLAYWRIGHT_BLOCK_RESOURCES=false`(기본): 리소스 로딩과 HTTP 캐시 유지. `true`로 설정하면 이미지/미디어/폰트를 차단하고 캐시는 비활성화되며, 확인 페이지 감지 후에는 리소스를 허용

모바일 에뮬레이션은 서버의 접속 IP를 바꾸지 않으며 차단 해제를 보장하지 않습니다.
`ABORT_ON_BLOCK=true`이면 차단 감지 후 남은 후보 요청을 중단하고, 다음 주기까지 쿨다운을 적용합니다.
`auto` 모드에서도 차단 뒤 HTTP fallback 요청을 보내지 않습니다.

2026-12-01 운영 로그에서는 06:14~12:01(KST)에 HTTP 429와 Turnstile 확인 페이지가 반복됐고,
12:11부터 코드 변경 없이 정상 수집이 재개됐습니다. 당시 실행 Chromium은 156, 모바일 UA는 153이었습니다.
이 불일치와 요청마다 컨텍스트를 초기화하던 동작을 수정했지만, 사이트의 차단 판단 원인은 확인되지 않았습니다.
운영의 10분 고정 쿨다운은 수동 차단 해제 후 빠르게 재개하려는 기존 설정을 유지합니다.

참고: [Playwright 라우팅과 캐시](https://playwright.dev/docs/api/class-browsercontext#browser-context-route),
[브라우저 저장소](https://playwright.dev/docs/auth#session-storage).
확인 페이지의 PAT 401이나 일부 `*.challenges.cloudflare.com` DNS 실패만으로 네트워크 장애를 단정하지 않습니다.
[Cloudflare 공식 설명](https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/)에서 정상 동작일 수 있음을 안내합니다.

## 6) 로그 레벨

- `LOG_LEVEL=debug|info|error`
- 운영 권장: `LOG_LEVEL=info`

레벨별 출력 기준:

- `debug`: 상세 파싱 요약/DRY-RUN 상세
- `info`: 폴링 시작/대기/정상 알림/상태 전환
- `error`: 전송 실패, Redis 오류, 치명 오류

## 7) 배포 체크포인트

- Deployment는 `imagePullPolicy: Always`로 최신 태그를 매번 pull
- Redis + Lease RBAC를 먼저 적용한 뒤 앱 Deployment 적용
- Secret/ConfigMap 반영 후 Pod 재시작으로 최신 설정 반영
