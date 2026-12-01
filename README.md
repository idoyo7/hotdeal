# fmkorea-hotdeal-monitor

FMKorea 핫딜 게시판을 Playwright 기반으로 주기적으로 크롤링해서, 설정한 키워드가 제목에 포함될 때
Slack 또는 Telegram으로 알림을 보내는 Node.js 기반 모니터입니다.

## 주요 기능

- FMKorea 핫딜 게시판 페이지를 일정 간격으로 조회
- 키워드 매칭(기본 제목 기준)으로 신규 게시글 감지
- 중복 알림 방지를 위한 게시글 ID 저장
- Redis + Kubernetes Lease 기반 중복 방지/리더 선출(HA)
- Slack Webhook / Telegram Bot API 중복 전송 지원
- `.env` 및 Kubernetes 환경변수 기반 설정
- Dockerfile + Kubernetes 배포 템플릿
- GitHub Actions로 빌드 후 Docker Hub에 푸시
- 기본은 BP(메모리 상태) 모드, `DRY_RUN`/`USE_FILE_STATE`를 통해 안전한 사전 점검과
  중복 알림 저장 방식 전환 지원

## 시작 방법

1. 의존성 설치

```bash
npm install
```

2. `.env` 작성

```bash
cp .env.example .env
```

3. 로컬 실행(권장)

```bash
./scripts/run-local.sh
```

스크립트는 다음을 수행합니다.

- `.env`가 없으면 `.env.example`을 복사
- TypeScript 빌드
- 컨테이너처럼 동작하는 단발 실행(`RUN_ONCE=true`) 및 DRY_RUN 기본 동작
- pod 시작 직후 최근 24시간 키워드 매칭 결과 로그 출력

원하면 수동으로 실행도 가능합니다.

```bash
npm run build
RUN_ONCE=true DRY_RUN=true npm start
```

4. 테스트

```bash
npm test
```

테스트는 TypeScript 빌드 후 `tests/*.js` 기반의 Node 테스트 스위트를 실행합니다.
실제 Chromium 세션·저장소·캐시·탭 정리는 로컬 HTTP fixture로 별도 검증할 수 있습니다.
브라우저 경로를 지정하지 않으면 이 통합 테스트는 건너뜁니다.

```bash
npm run build
HOTDEAL_TEST_BROWSER_PATH=/usr/bin/chromium node --test tests/browserSession.test.js
HOTDEAL_TEST_BROWSER_PATH=/usr/bin/chromium HOTDEAL_TEST_XVFB_PATH=/usr/bin/Xvfb node --test tests/nativeBrowser.test.js
```

## 로컬 Docker 테스트

```bash
npm run docker:test
```

도커 테스트는 이미지를 빌드하고 `.env`를 주입해 `RUN_ONCE=true` + `DRY_RUN=true`로
한 번 실행해 컨테이너에서 보이는 로그를 바로 확인합니다.

Docker는 Xvfb 화면에서 시스템 Chromium을 일반 브라우저로 실행하고,
모니터가 `http://127.0.0.1:9222`의 CDP에 연결해 기본 프로필을 사용합니다.
Chromium 자체의 데스크톱 UA·화면·기기 설정을 유지하며, 사이트의 확인 스크립트가
토큰을 발급받고 확인 요청을 제출할 수 있도록 페이지를 엽니다.
프로필은 컨테이너의 `/tmp/hotdeal-browser`에 보관되며, Pod를 교체하면 새로 시작합니다.
CDP 포트는 loopback에만 열고 Service나 Ingress로 노출하지 않습니다.

`PLAYWRIGHT_NATIVE_BROWSER=false`이면 기존 Playwright 브라우저 기동 방식을 사용합니다.
명시적인 `PLAYWRIGHT_CDP_ENDPOINT` 또는 `PLAYWRIGHT_WS_ENDPOINT`가 있으면 해당 원격 브라우저에 연결합니다.
실행 스크립트는 Chromium·Xvfb 종료를 감시하고, 종료 신호를 받으면 먼저 모니터의 진행 중인
알림 전송을 기다린 뒤 브라우저를 정리합니다(기본 유예 75초).

참고: fmkorea가 430/429 차단 페이지를 반환하면 확인 페이지의 자동 진행을 기다립니다.
통과하지 못하면 `ABORT_ON_BLOCK=true`(기본)에 따라 해당 수집을 중단하고 쿨다운을 적용합니다.
이 경우 미러나 HTTP fallback으로 추가 요청하지 않습니다. 일반적인 요청 실패에는
`BOARD_MIRROR_FALLBACK` 설정에 따라 모바일/데스크톱 미러를 시도합니다.

기본 크롤링 모드는 `CRAWL_MODE=playwright`입니다.
필요하면 `http` 또는 `auto`로 바꿔서 실행할 수 있습니다.

운영 동작(주기/필터/리더 선출/중복 방지) 상세는 `docs/runtime-behavior.md`를 참고하세요.

`MAX_PAGES_PER_POLL`을 1보다 크게 두면 page=2, page=3 ... 형태의 목록 페이지까지 순차 확인합니다.
`MAX_ITEMS_PER_POLL`은 최종 수집 상한치이므로 페이지를 늘리더라도 이 값까지만 실제 알림 후보로 사용됩니다.


## 환경 변수

| 변수 | 설명 |
|---|---|
| `FMKOREA_BOARD_URL` | 모니터링할 게시판 URL (기본값: `https://m.fmkorea.com/hotdeal`) |
| `FMKOREA_BOARD_URLS` | 추가 후보 게시판 URL(쉼표 구분) — 첫 URL 실패 시 순차 시도 |
| `CRAWL_MODE` | `playwright` / `auto` / `http` (기본 `playwright`) |
| `ALERT_KEYWORDS` | 콤마 구분 키워드 (기본: `삼다수,요기요`) |
| `REQUEST_INTERVAL_MS` | 조회 주기 (밀리초, 기본: `180000`) |
| `REQUEST_INTERVAL_JITTER_MS` | 수집 완료 후 대기 시간을 조회 주기 ±N ms에서 균등 추출 (기본: `60000`, `0`이면 고정 주기). `300000` 주기와 `60000` jitter는 4~6분, 평균 5분. 차단 쿨다운에는 미적용 |
| `REQUEST_DELAY_MS` | 한 사이클 안에서 요청 사이 기본 지연 (밀리초, 기본: `1500`) |
| `REQUEST_DELAY_JITTER_MS` | 요청 사이 지연에 더하는 무작위 0~N ms (기본: `1000`) |
| `ABORT_ON_BLOCK` | 안티봇 차단 감지 시 해당 사이클을 즉시 중단 (기본: `true`) |
| `BLOCK_COOLDOWN_BASE_MS` | 차단 후 첫 쿨다운 (밀리초, 연속 차단마다 2배, 기본: `600000`) |
| `BLOCK_COOLDOWN_MAX_MS` | 쿨다운 상한 (밀리초, 기본: `3600000`) |
| `BOARD_MIRROR_FALLBACK` | 실패 시 m./www. 미러 시도 (기본: `true`) |
| `DDOS_CHECK_CANDIDATE` | `ddosCheckOnly=1` 후보 URL 추가 시도 (기본: `true`) |
| `REQUEST_TIMEOUT_MS` | HTTP 타임아웃 (밀리초, 기본: `20000`) |
| `MAX_ITEMS_PER_POLL` | 한 번 조회에서 분석할 최대 게시글 수 (기본: `30`) |
| `MAX_PAGES_PER_POLL` | 일반 주기에서 순회할 최대 페이지 수 (기본: `1`) |
| `STARTUP_MAX_ITEMS_PER_POLL` | 시작 직후 첫 루프에서 분석할 최대 게시글 수 (기본: `MAX_ITEMS_PER_POLL`) |
| `STARTUP_MAX_PAGES_PER_POLL` | 시작 직후 첫 루프에서 순회할 최대 페이지 수 (기본: `MAX_PAGES_PER_POLL`) |
| `STATE_FILE_PATH` | 중복 방지 저장 경로 (기본: 빈 값, file-state 비활성) |
| `USE_FILE_STATE` | `true`면 `STATE_FILE_PATH`에 상태 저장, 기본은 `false` |
| `USE_REDIS_STATE` | `true`면 Redis를 중복 방지 상태 저장소로 사용 |
| `REDIS_URL` | Redis 연결 URL (예: `redis://fmkorea-hotdeal-redis:6379`) |
| `REDIS_KEY_PREFIX` | Redis key prefix (기본: `hotdeal:seen:`) |
| `REDIS_TTL_SECONDS` | Redis 상태 key TTL (초, 기본: `604800` = 7일) |
| `LEADER_ELECTION_ENABLED` | Kubernetes Lease 기반 leader election 사용 여부 (`true`/`false`) |
| `LEADER_ELECTION_LEASE_NAME` | Lease 리소스 이름 (기본: `fmkorea-hotdeal-monitor`) |
| `LEADER_ELECTION_NAMESPACE` | Lease를 관리할 namespace (기본: `POD_NAMESPACE` 또는 `default`) |
| `LEADER_ELECTION_IDENTITY` | 리더 식별자 (기본: `POD_NAME` 또는 `monitor-<pid>`) |
| `LEADER_ELECTION_LEASE_DURATION_SECONDS` | Lease 만료 시간(초, 기본: `30`) |
| `LEADER_ELECTION_RENEW_INTERVAL_MS` | Lease 갱신 주기(ms, 기본: `10000`) |
| `LOG_LEVEL` | 로그 레벨 (`debug` / `info` / `error`, 기본 `info`) |
| `DRY_RUN` | `true`면 알림 전송 없이 로그만 출력 |
| `RUN_ONCE` | `true`면 한 번만 실행 후 종료 |
| `USER_AGENT` | HTTP 및 데스크톱 Playwright 요청 User-Agent. 모바일 Playwright는 기기 프리셋의 UA 사용 |
| `PLAYWRIGHT_WS_ENDPOINT` | 원격 Playwright 브라우저 WebSocket endpoint(선택) |
| `PLAYWRIGHT_CDP_ENDPOINT` | 일반 Chromium의 CDP 주소. 기본 프로필을 그대로 사용하며 UA·모바일 설정을 덮어쓰지 않음. `WS_ENDPOINT`와 동시 설정 불가 |
| `PLAYWRIGHT_NATIVE_BROWSER` | Docker 실행 스크립트에서 일반 Chromium과 Xvfb를 기동 (기본 `true`). `false`면 기존 Playwright 기동. 명시적 원격 endpoint 또는 HTTP 모드에서는 기동하지 않음 |
| `PLAYWRIGHT_SHUTDOWN_GRACE_SECONDS` | 실행 스크립트가 종료 시 모니터를 먼저 기다리는 시간 (기본 `75`, 범위 `0~80`초). 이후 브라우저 정리에 최대 5초. 배포 종료 유예는 90초 |
| `PLAYWRIGHT_EXECUTABLE_PATH` | 로컬 Chromium/Chrome 실행 파일 경로(선택) |
| `PLAYWRIGHT_HEADLESS` | Playwright가 직접 기동하는 브라우저의 헤드리스 모드 (`true`/`false`). CDP 연결에서는 적용하지 않음 |
| `PLAYWRIGHT_MOBILE` | Playwright 직접 기동 시 Pixel 7 모바일 에뮬레이션 (기본 `true`). Docker의 일반 Chromium/CDP 모드에서는 브라우저 자체 설정 사용 |
| `PLAYWRIGHT_NAV_TIMEOUT_MS` | Playwright 페이지 로딩 타임아웃(ms) |
| `PLAYWRIGHT_WAIT_AFTER_LOAD_MS` | DOM 로딩 후 추가 대기(ms) |
| `PLAYWRIGHT_CHALLENGE_WAIT_MS` | 대기형 안티봇 챌린지 통과를 기다리는 최대 시간(ms, 기본 `30000`, `0`이면 끔) |
| `PLAYWRIGHT_PERSIST_COOKIES` | Playwright 직접 기동 시 컨텍스트를 유지해 쿠키·저장소·캐시를 재사용 (기본 `true`). `false`면 요청마다 새 컨텍스트 사용. CDP 모드의 외부 기본 프로필은 이 설정과 관계없이 유지 |
| `PLAYWRIGHT_BLOCK_RESOURCES` | 이미지/미디어/폰트 요청을 차단하는 절약 모드 (기본 `false`). `true`면 HTTP 캐시도 비활성화되며, 확인 페이지 감지 후에는 리소스 허용 |
| `METRICS_PORT` | k8s 엔트리포인트의 Prometheus `/metrics` 포트 (기본 `9464`, `0`이면 끔) |
| `SLACK_WEBHOOK_URL` | Slack Incoming Webhook URL |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot Token |
| `TELEGRAM_CHAT_ID` | Telegram Chat ID |
| `TELEGRAM_MENTION_RULES` | 키워드별 텔레그램 멘션 규칙. 콤마로 규칙 구분, `키워드=대상\|대상` 형식(대상은 `\|`로 구분). 대상은 `@username`(5~32자) 또는 숫자 user id. 예: `보먹돼=@mont_k\|123456789,장어=@mont_k`. 매칭된 키워드의 대상들만 메시지 끝에 `CC:` 로 추가됨(텔레그램 전용). 형식이 잘못된 항목은 무시됨 |
| `POST_SELECTOR` | 게시글 항목 선택자(선택) |
| `LINK_SELECTOR` | 링크 선택자(선택) |
| `TITLE_SELECTOR` | 제목 선택자(선택) |
| `ENABLE_LEGACY_DOM_FALLBACK_SCRAPE` | 구식 DOM fallback 추출(`doc('*')` 전체 순회) 사용 여부 (`true`/`false`, 기본 `false`) |

Slack 또는 Telegram 둘 다 설정하면 둘 다 전송됩니다.

Docker 기본값은 로그인 없는 일반 Chromium/CDP 모드입니다. UA를 재작성하지 않으며,
모니터가 연 탭과 그 팝업만 수집 후 닫고 기존 프로필의 다른 탭은 유지합니다.
Playwright를 직접 기동하는 로컬/Lambda 모드에서는 기본적으로 Android Chrome 모바일 설정을 사용하며,
요청마다 User-Agent를 바꾸지 않고 Chrome 버전은 실제 실행 중인 브라우저에서 가져옵니다.
같은 기기 설정의 컨텍스트를 계속 사용하므로 차단 응답의 쿠키 갱신·삭제도 다음 요청에 반영됩니다.
기본 설정에서는 리소스를 가로채지 않아 브라우저의 이미지 로딩과 HTTP 캐시가 동작합니다.
탭은 요청마다 닫으므로 `sessionStorage`는 유지되지 않습니다. Playwright 직접 기동 모드의 상태는
브라우저 교체(기본 24시간)·장애·프로세스 재시작 시 초기화됩니다.
CDP 모드에서는 연결을 끊어도 외부 Chromium과 그 프로필이 유지됩니다.
모바일 에뮬레이션은 실제 휴대폰이나 이동통신망 접속으로 전환하는 기능이 아니므로 서버 IP는 그대로이고,
차단 해제를 보장하지 않습니다. 차단 시 중단 및 쿨다운 설정은 계속 적용됩니다.

`REQUEST_INTERVAL_JITTER_MS`는 기존의 0~N 추가 지연에서 ±N 대칭 범위로 변경됐습니다.
미설정 시 기본 랜덤 폭도 `0`에서 `60000`(±1분)으로 변경됐습니다.
예제 설정은 `REQUEST_INTERVAL_MS=300000`, `REQUEST_INTERVAL_JITTER_MS=60000`이며,
수집 완료 후 다음 수집까지 매번 4~6분을 기다립니다. 수집 시작 간격에는 수집에 걸린 시간도 더해집니다.
랜덤 폭이 너무 크면 최소 1초 대기를 확보하도록 폭을 줄이며, `monitor.poll.scheduled.waitMs` 로그에서
실제로 선택된 대기 시간을 확인할 수 있습니다.

## Kubernetes 배포

**이 저장소에는 배포 매니페스트가 없습니다.** K8s 형상은 ArgoCD가 관리하는 별도 저장소에 있습니다.

| 항목 | 값 |
| --- | --- |
| 매니페스트 저장소 | `idoyo7/montstrap` |
| 경로 | `hub/hotdeal/manifests/` |
| ArgoCD Application | `hotdeal` (namespace `argocd`) |
| 배포 네임스페이스 | `hotdeal` |
| 동기화 정책 | `automated` + `selfHeal` + `prune` |

구성은 Redis 상태 저장 + Lease 기반 leader election입니다.
Redis TTL(기본 7일) 동안 중복 상태가 유지되며, 다중 Pod에서도 리더 1개만 폴링을 수행합니다.

### 설정 변경 방법

`ALERT_KEYWORDS` 같은 런타임 설정은 montstrap의 `hub/hotdeal/manifests/configmap.yaml`을 수정하고
`main`에 push하면 ArgoCD가 자동 동기화합니다.

Deployment에 `reloader.stakater.com/auto: "true"`가 붙어 있어 ConfigMap/Secret이 바뀌면
Reloader가 자동으로 롤아웃합니다. `envFrom`으로 주입되는 환경변수는 파드 기동 시 1회만 읽히므로
이 애노테이션이 없으면 ConfigMap만 바꿔서는 반영되지 않습니다.

### 이미지 태그

`main` push마다 `.github/workflows/ci.yml`이 이미지를 빌드해 Docker Hub에 올리고,
montstrap의 `kustomization.yaml`에 있는 `images[].newTag`를 6자리 SHA로 bump합니다.
매니페스트에 태그를 직접 적지 않습니다.

### Redis 재시작 정책

`redis.yaml`은 Redis를 StatefulSet + PVC로 배포합니다.
버전/호환성 관리를 위해 annotation(`component-version`, `compat-major`)을 넣어두었고,
`updateStrategy: OnDelete`로 설정되어 있어 이미지 태그/annotation 변경만으로는 자동 재시작되지 않습니다.
즉 메이저 호환 정책 안에서 버전 값을 올리더라도 운영자가 Pod를 명시적으로 재시작하기 전까지는
기존 Redis 인스턴스를 계속 사용합니다.

`latest` 태그를 사용할 때는 `imagePullPolicy: Always`로 설정되어 있어 매 배포 시 최신 이미지를 pull 합니다.

## GitHub Actions

`.github/workflows/ci.yml`는 `main` 브랜치 push 시 Docker build 후 Docker Hub로 push 합니다.
`workflow_dispatch`로 수동 실행할 때는 `main` 브랜치에서만 push 하고,
다른 브랜치에서는 build만 수행합니다.

워크플로우는 빌드 시작 전에 Docker Hub 로그인 검증을 먼저 수행합니다.
Docker Hub 사용자명은 `montkim9`로 고정되어 있습니다.

GitHub Repository Secrets에 아래 항목을 설정하세요.
- `docker_password`

참고: 기존 대문자 시크릿(`DOCKER_PASSWORD`)도 fallback으로 지원합니다.

푸시 태그
- `montkim9/fmkorea-hotdeal-monitor:latest`
- `montkim9/fmkorea-hotdeal-monitor:<commit sha 6자리>`

빌드 아키텍처는 `linux/amd64`(x86_64) 단일로 설정되어 있습니다.

## 컨테이너 로그에서 최근 1주일 + 키워드 확인 예시

```
[$TIME] Daily keyword summary for board (YYYY-MM-DD), keyword(s): 삼다수,요기요
- [MATCHED] [2026-03-03T12:34:56.000Z] [삼다수] 2L ... -> https://www.fmkorea.com/link
- [UNPARSEABLE] [invalid-date] [삼다수] 3L ... -> https://www.fmkorea.com/link
```

`ALERT_KEYWORDS`에 `삼다수,요기요`를 넣으면 키워드 매칭 게시물이 발견될 때 알림을 전송합니다.

파싱이 실패해 `publishedAt`이 비어 있을 때는 최근 로그에서 확인할 수 있도록
`No parseable date` 항목을 함께 출력합니다.
`sambdasu-batch.sh` (또는 `run-sambdasu-batch.sh`)는 실제 집계 전용으로 아래와 같이 분류해 보여줍니다.

연속 백그라운드 모드는 `--bg` 파라미터 하나로 실행할 수 있습니다.

```bash
bash scripts/sambdasu-batch.sh --bg
```

기본 로그/프로세스 파일:
- `logs/sambdasu-batch.log`
- `logs/sambdasu-batch.pid`

중지는 아래처럼 가능합니다.

```bash
kill "$(cat logs/sambdasu-batch.pid)"
```

기존 호환을 위해 `run-samdau-batch.sh`, `run-sambda-batch.sh`는 내부적으로
`run-sambdasu-batch.sh`를 호출합니다.

`config/telegram` 또는 `config/telegram.env`를 사용할 때 Telegram 실제 전송을 하려면
`TELEGRAM_BOT_TOKEN`과 `TELEGRAM_CHAT_ID`가 모두 있어야 합니다.

`TELEGRAM_CHAT_ID`가 없으면 `config/chatid`의 첫 유효 라인을 자동으로 읽습니다.
`config/chatid`는 `TELEGRAM_CHAT_ID=...` 또는 값 단독 한 줄 형식 둘 다 지원합니다.
채널 ID가 `100...` 형태로 저장되어 있으면 실행 시 `-100...` 형태로 자동 보정합니다.

- raw 형식: 1줄 `token`, 2줄 `chat_id`
- key=value 형식: `TELEGRAM_BOT_TOKEN=...`, `TELEGRAM_CHAT_ID=...`

- `UNPARSEABLE`: 날짜 파싱 실패/누락 매칭 게시물
- `파싱 가능한 날짜가 없거나...` 메시지: 추출 날짜 신뢰도가 낮아 매칭 결괏값이 참고용이 됩니다.
- `차단/접근차단` 메시지: FMKorea 차단 응답이 감지된 상태에서 결과 신뢰도가 낮습니다.

## 일회성 키워드 테스트 (로컬/도커)

```bash
# 로컬 단발 테스트 (기본 키워드: 삼다수,요기요)
npm run run:once:local

# 도커 단발 테스트 (기본 키워드: 삼다수,요기요)
npm run run:once:docker
```

원하면 키워드를 바꿔 실행할 수 있습니다.

```bash
ALERT_KEYWORDS="삼다수" npm run run:once:local
ALERT_KEYWORDS="요기요" npm run run:once:docker
```

## 라이선스

MIT
