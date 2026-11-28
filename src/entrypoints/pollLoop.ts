import { logger } from '../logger.js';
import { AntiBotBlockedError } from '../monitor.js';

/**
 * k8s 엔트리포인트의 while 루프에서 쓰는 연속 실패 카운터 상태.
 * 순수 함수로 분리해둔 이유는 index.ts/k8s.ts 는 모듈 로드 시점에
 * main() 을 곧바로 실행해버려서(사이드이펙트) 직접 임포트해 테스트하기
 * 어렵기 때문이다 — 이 상태 전이 로직만 별도 모듈로 떼어 단위 테스트한다.
 */
export type PollLoopState = {
  consecutiveFailures: number;
  /** 직전 폴이 안티봇 차단으로 실패했는지 */
  lastFailureBlocked?: boolean;
  /** 연속으로 차단된 폴 횟수 (성공/비차단 실패 시 0) */
  consecutiveBlocked?: number;
};

export const MAX_CONSECUTIVE_POLL_FAILURES = 5;

export const nextPollLoopStateOnSuccess = (
  state: PollLoopState,
  partialBlocked = false
): { state: PollLoopState; readinessChanged: boolean } => {
  // 부분 성공(차단으로 중단됐지만 글을 받아 알림까지 처리): 실패 카운트는 0 으로 되돌려
  // readiness 에 영향을 주지 않되, consecutiveBlocked 는 올려 쿨다운이 지수로 늘게 한다.
  if (partialBlocked) {
    return {
      state: {
        consecutiveFailures: 0,
        lastFailureBlocked: true,
        consecutiveBlocked: (state.consecutiveBlocked ?? 0) + 1,
      },
      readinessChanged: state.consecutiveFailures > 0,
    };
  }

  if (state.consecutiveFailures === 0) {
    return {
      state: state.consecutiveBlocked || state.lastFailureBlocked
        ? { consecutiveFailures: 0 }
        : state,
      readinessChanged: false,
    };
  }

  return { state: { consecutiveFailures: 0 }, readinessChanged: true };
};

export const nextPollLoopStateOnFailure = (
  state: PollLoopState,
  maxConsecutiveFailures: number = MAX_CONSECUTIVE_POLL_FAILURES,
  blocked = false
): { state: PollLoopState; shouldMarkNotReady: boolean } => {
  const consecutiveFailures = state.consecutiveFailures + 1;
  return {
    state: {
      consecutiveFailures,
      lastFailureBlocked: blocked,
      consecutiveBlocked: blocked ? (state.consecutiveBlocked ?? 0) + 1 : 0,
    },
    shouldMarkNotReady: consecutiveFailures >= maxConsecutiveFailures,
  };
};

/**
 * 폴링 사이클 한 번(리더 선출 확인 + pollOnce)을 실행한다. 실패해도 예외를
 * 밖으로 던지지 않고 삼켜서 while 루프가 계속 살아있게 한다 — k8s API
 * 오류(ENETUNREACH 등)나 크롤 실패로 프로세스가 죽어 파드가 재시작하는 걸 막는다.
 * 연속 실패가 임계치에 도달하면 markReady(false) 로 readiness 를 내려
 * 프로브가 알아채게 하고, 회복하면 되돌린다.
 */
/**
 * 다음 폴까지 대기 시간. 직전 폴이 차단이면 base * 2^(연속차단-1) 을 max 로 캡한
 * 쿨다운을, 아니면 요청 주기(+jitter)를 쓴다. random 은 테스트용 주입점.
 */
export const computeNextWaitMs = (
  state: PollLoopState,
  config: {
    requestIntervalMs: number;
    requestIntervalJitterMs?: number;
    blockCooldownBaseMs: number;
    blockCooldownMaxMs: number;
  },
  random: () => number = Math.random
): number => {
  const blockedCount = state.consecutiveBlocked ?? 0;
  if (state.lastFailureBlocked && blockedCount > 0) {
    const exponent = Math.min(blockedCount - 1, 30);
    return Math.min(config.blockCooldownBaseMs * 2 ** exponent, config.blockCooldownMaxMs);
  }
  const jitter = Math.max(0, config.requestIntervalJitterMs ?? 0);
  return config.requestIntervalMs + Math.floor(random() * jitter);
};

export type PollAttemptOutcome = 'success' | 'partial' | 'blocked' | 'failed';

/**
 * 폴 옵션 선택. startup(백필) 옵션은 첫 성공 전까지 쓰되, 직전 시도가 차단으로
 * 실패했다면 steady 옵션으로 요청량을 줄인다 — 차단은 요청량이 많을 때 3~4번째
 * 연속 요청에서 주로 걸리므로 startup 으로 재시도하면 악순환이 된다.
 * 비차단 실패(네트워크 오류 등)는 백필이 결국 성공해야 하므로 startup 을 유지한다.
 */
export const selectPollPhase = (
  firstRun: boolean,
  lastFailureBlocked: boolean | undefined
): 'startup' | 'steady' => (firstRun && !lastFailureBlocked ? 'startup' : 'steady');

export const runPollAttempt = async (
  /** cancelled: 폴을 실행하지 않고 반환(리더 대기 중 shutdown 등) — 성공/실패 어느 쪽으로도 집계하지 않는다. */
  attempt: () => Promise<void | { blocked?: boolean; cancelled?: boolean }>,
  state: PollLoopState,
  markReady: (ready: boolean) => void,
  onOutcome?: (outcome: PollAttemptOutcome) => void
): Promise<PollLoopState> => {
  try {
    const outcome = await attempt();
    if (outcome?.cancelled === true) {
      return state;
    }
    const partialBlocked = outcome?.blocked === true;

    const result = nextPollLoopStateOnSuccess(state, partialBlocked);
    if (result.readinessChanged) {
      markReady(true);
    }
    onOutcome?.(partialBlocked ? 'partial' : 'success');
    return result.state;
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    const blocked = error instanceof AntiBotBlockedError;
    const result = nextPollLoopStateOnFailure(state, MAX_CONSECUTIVE_POLL_FAILURES, blocked);
    onOutcome?.(blocked ? 'blocked' : 'failed');

    logger.error('poll cycle failed', error, {
      event: 'monitor.poll.failed',
      reason,
      consecutiveFailures: result.state.consecutiveFailures,
      blocked,
    });

    if (result.shouldMarkNotReady) {
      markReady(false);
    }

    return result.state;
  }
};

/**
 * 1회 실행(RUN_ONCE) 모드에서 폴 사이클이 실패했는지. 연속 폴링 모드는 실패해도
 * 계속 돌아야 하지만, run:once 스크립트와 Docker 스모크 테스트는 실패를
 * exit code 로 구분할 수 있어야 한다.
 */
export const runOnceFailed = (state: PollLoopState): boolean =>
  state.consecutiveFailures > 0;

/**
 * 기동 시점 store.load() 실패로 프로세스가 죽는 걸 막는다(fail-open).
 * 나머지 상태 저장소 접근은 전부 fail-open인데 여기만 예외였다 — Redis 가
 * 죽어 있어도 CrashLoopBackOff 에 빠지지 않고 계속 진행해야 한다.
 */
export const loadStateStoreSafely = async (
  store: { load(): Promise<void> }
): Promise<void> => {
  try {
    await store.load();
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn('state store load failed; continuing without prior state', {
      event: 'stateStore.load.failed',
      reason,
    });
  }
};
