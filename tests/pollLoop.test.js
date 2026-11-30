import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_CONSECUTIVE_POLL_FAILURES,
  nextPollLoopStateOnFailure,
  nextPollLoopStateOnSuccess,
  runPollAttempt,
  loadStateStoreSafely,
  runOnceFailed,
  computeNextWaitMs,
  selectPollPhase,
  incompleteCycleError,
} from '../dist/entrypoints/pollLoop.js';

const captureLog = async (run) => {
  const captured = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => captured.push(args.join(' '));
  console.warn = (...args) => captured.push(args.join(' '));
  console.error = (...args) => captured.push(args.join(' '));

  try {
    const result = await run();
    return { captured, result };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
};

// --- 순수 상태 전이 함수 ---

test('nextPollLoopStateOnFailure increments the consecutive failure counter', () => {
  const result = nextPollLoopStateOnFailure({ consecutiveFailures: 0 });
  assert.strictEqual(result.state.consecutiveFailures, 1);
  assert.strictEqual(result.shouldMarkNotReady, false);
});

test('nextPollLoopStateOnFailure signals not-ready once the threshold is reached', () => {
  let state = { consecutiveFailures: 0 };
  let shouldMarkNotReady = false;

  for (let i = 0; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) {
    const result = nextPollLoopStateOnFailure(state);
    state = result.state;
    shouldMarkNotReady = result.shouldMarkNotReady;
  }

  assert.strictEqual(state.consecutiveFailures, MAX_CONSECUTIVE_POLL_FAILURES);
  assert.strictEqual(shouldMarkNotReady, true);
});

test('nextPollLoopStateOnSuccess resets the counter and reports a readiness change after failures', () => {
  const afterFailures = nextPollLoopStateOnFailure({ consecutiveFailures: 2 });
  const recovered = nextPollLoopStateOnSuccess(afterFailures.state);
  assert.strictEqual(recovered.state.consecutiveFailures, 0);
  assert.strictEqual(recovered.readinessChanged, true);
});

test('nextPollLoopStateOnSuccess is a no-op when already healthy', () => {
  const result = nextPollLoopStateOnSuccess({ consecutiveFailures: 0 });
  assert.strictEqual(result.state.consecutiveFailures, 0);
  assert.strictEqual(result.readinessChanged, false);
});

// --- runPollAttempt: 루프가 예외로 죽지 않고 살아있는지 ---

test('runPollAttempt keeps the loop alive across repeated failures and resets on recovery', async () => {
  let state = { consecutiveFailures: 0 };
  const readyCalls = [];
  const markReady = (ready) => readyCalls.push(ready);

  let callCount = 0;
  const attempt = async () => {
    callCount += 1;
    if (callCount <= 3) {
      throw new Error(`boom ${callCount}`);
    }
  };

  const { captured } = await captureLog(async () => {
    for (let i = 0; i < 4; i += 1) {
      state = await runPollAttempt(attempt, state, markReady);
    }
  });

  assert.strictEqual(callCount, 4, '4번째 시도까지 루프가 계속 돌아야 한다');
  assert.strictEqual(state.consecutiveFailures, 0, '성공 후 카운터가 리셋돼야 한다');
  assert.deepStrictEqual(readyCalls, [true], '실패 3회는 임계치(5) 미만이라 not-ready 마킹은 없어야 한다');

  const failLogs = captured
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === 'monitor.poll.failed');
  assert.strictEqual(failLogs.length, 3);
  assert.ok(failLogs.every((entry) => typeof entry.reason === 'string' && entry.reason.length > 0));
});

test('runPollAttempt marks not-ready once consecutive failures reach the threshold', async () => {
  let state = { consecutiveFailures: 0 };
  const readyCalls = [];
  const markReady = (ready) => readyCalls.push(ready);
  const attempt = async () => {
    throw new Error('persistent failure');
  };

  await captureLog(async () => {
    for (let i = 0; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) {
      state = await runPollAttempt(attempt, state, markReady);
    }
  });

  assert.strictEqual(state.consecutiveFailures, MAX_CONSECUTIVE_POLL_FAILURES);
  assert.deepStrictEqual(readyCalls, [false]);
});

test('runPollAttempt does not call markReady on an uninterrupted string of successes', async () => {
  let state = { consecutiveFailures: 0 };
  const readyCalls = [];
  const markReady = (ready) => readyCalls.push(ready);
  const attempt = async () => {};

  for (let i = 0; i < 3; i += 1) {
    state = await runPollAttempt(attempt, state, markReady);
  }

  assert.strictEqual(state.consecutiveFailures, 0);
  assert.deepStrictEqual(readyCalls, []);
});

// --- loadStateStoreSafely: 기동 시점 store.load() 실패해도 예외를 밖으로 내보내지 않는다 ---

test('loadStateStoreSafely does not throw when store.load() rejects', async () => {
  const stubStore = {
    load: async () => {
      throw new Error('redis unreachable');
    },
  };

  await assert.doesNotReject(() => loadStateStoreSafely(stubStore));
});

test('loadStateStoreSafely logs stateStore.load.failed with the reason when load() rejects', async () => {
  const stubStore = {
    load: async () => {
      throw new Error('redis unreachable');
    },
  };

  const { captured } = await captureLog(() => loadStateStoreSafely(stubStore));
  const warnings = captured
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === 'stateStore.load.failed');

  assert.strictEqual(warnings.length, 1);
  assert.strictEqual(warnings[0].reason, 'redis unreachable');
});

test('loadStateStoreSafely calls through to store.load() when it succeeds', async () => {
  let loaded = false;
  const stubStore = {
    load: async () => {
      loaded = true;
    },
  };

  await loadStateStoreSafely(stubStore);
  assert.strictEqual(loaded, true);
});

test('runOnceFailed는 폴이 한 번이라도 실패했을 때만 true', () => {
  assert.equal(runOnceFailed({ consecutiveFailures: 0 }), false);
  assert.equal(runOnceFailed({ consecutiveFailures: 1 }), true);
  assert.equal(runOnceFailed({ consecutiveFailures: 3 }), true);
});

const waitConfig = {
  requestIntervalMs: 1000,
  requestIntervalJitterMs: 0,
  blockCooldownBaseMs: 600_000,
  blockCooldownMaxMs: 3_600_000,
};

test('computeNextWaitMs: 차단 쿨다운은 2배씩 늘고 상한에서 멈춘다', () => {
  const waits = [];
  let state = { consecutiveFailures: 0 };
  for (let i = 0; i < 5; i += 1) {
    state = nextPollLoopStateOnFailure(state, 5, true).state;
    waits.push(computeNextWaitMs(state, waitConfig));
  }
  assert.deepEqual(waits, [600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000]);
});

test('computeNextWaitMs: 성공하면 쿨다운이 리셋되고 일반 주기를 쓴다', () => {
  let state = nextPollLoopStateOnFailure({ consecutiveFailures: 0 }, 5, true).state;
  state = nextPollLoopStateOnSuccess(state).state;
  assert.equal(state.consecutiveBlocked ?? 0, 0);
  assert.equal(computeNextWaitMs(state, waitConfig), 1000);
});

test('computeNextWaitMs: 비차단 실패는 연속 차단 카운터를 리셋한다', () => {
  let state = nextPollLoopStateOnFailure({ consecutiveFailures: 0 }, 5, true).state;
  state = nextPollLoopStateOnFailure(state, 5, false).state;
  assert.equal(state.consecutiveBlocked, 0);
  assert.equal(computeNextWaitMs(state, waitConfig), 1000);
});

test('computeNextWaitMs: 5분 ±1분으로 매번 새 대기 시간을 뽑는다', () => {
  const config = { ...waitConfig, requestIntervalMs: 300_000, requestIntervalJitterMs: 60_000 };
  const samples = [0, 0.225, 0.5, 0.775, 1 - Number.EPSILON];
  const random = () => samples.shift();
  const waits = Array.from({ length: 5 }, () => computeNextWaitMs({ consecutiveFailures: 0 }, config, random));
  assert.deepEqual(waits, [240_000, 267_000, 300_000, 333_000, 360_000]);
  assert.equal(waits.reduce((sum, wait) => sum + wait, 0) / waits.length, 300_000);
  assert.equal(samples.length, 0);
});

test('computeNextWaitMs: jitter가 없거나 음수면 고정 주기를 쓴다', () => {
  for (const requestIntervalJitterMs of [undefined, 0, -60_000]) {
    assert.equal(computeNextWaitMs(
      { consecutiveFailures: 0 },
      { ...waitConfig, requestIntervalMs: 300_000, requestIntervalJitterMs },
      () => { throw new Error('random must not be called'); }
    ), 300_000);
  }
});

test('computeNextWaitMs: 과도한 jitter도 최소 1초 대기와 대칭 범위를 보장한다', () => {
  const config = { ...waitConfig, requestIntervalMs: 300_000, requestIntervalJitterMs: 900_000 };
  assert.equal(computeNextWaitMs({ consecutiveFailures: 0 }, config, () => 0), 1_000);
  assert.equal(computeNextWaitMs({ consecutiveFailures: 0 }, config, () => 0.5), 300_000);
  assert.equal(computeNextWaitMs({ consecutiveFailures: 0 }, config, () => 1 - Number.EPSILON), 599_000);
  for (const requestIntervalMs of [0, -1_000, 500]) {
    assert.equal(computeNextWaitMs({ consecutiveFailures: 0 }, { ...config, requestIntervalMs }, () => 0), 1_000);
  }
});

test('computeNextWaitMs: jitter가 켜져도 차단 후 쿨다운은 줄이지 않는다', () => {
  const config = { ...waitConfig, requestIntervalMs: 300_000, requestIntervalJitterMs: 60_000 };
  let state = { consecutiveFailures: 0 };
  const waits = [];
  for (let i = 0; i < 5; i++) {
    state = nextPollLoopStateOnFailure(state, 5, true).state;
    waits.push(computeNextWaitMs(state, config, () => { throw new Error('random must not be called'); }));
  }
  assert.deepEqual(waits, [600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000]);
  state = nextPollLoopStateOnSuccess(state).state;
  assert.equal(computeNextWaitMs(state, config, () => 0), 240_000);
});

test('runPollAttempt: AntiBotBlockedError 는 차단 상태로 기록된다', async () => {
  const { AntiBotBlockedError } = await import('../dist/monitor.js');
  const { result } = await captureLog(() =>
    runPollAttempt(
      async () => {
        throw new AntiBotBlockedError('blocked');
      },
      { consecutiveFailures: 0 },
      () => {}
    )
  );
  assert.equal(result.lastFailureBlocked, true);
  assert.equal(result.consecutiveBlocked, 1);
  assert.equal(result.consecutiveFailures, 1);
});

test('nextPollLoopStateOnSuccess(partial): 실패 카운트는 0, consecutiveBlocked 는 증가, 쿨다운이 걸린다', () => {
  let state = { consecutiveFailures: 0 };
  const waits = [];
  for (let i = 0; i < 3; i += 1) {
    const r = nextPollLoopStateOnSuccess(state, true);
    state = r.state;
    assert.equal(r.readinessChanged, false);
    assert.equal(state.consecutiveFailures, 0);
    assert.equal(state.lastFailureBlocked, true);
    waits.push(computeNextWaitMs(state, waitConfig));
  }
  assert.equal(state.consecutiveBlocked, 3);
  assert.deepEqual(waits, [600_000, 1_200_000, 2_400_000]);
});

test('nextPollLoopStateOnSuccess(partial): 실패가 쌓여 있었다면 readiness 복구를 알린다', () => {
  const r = nextPollLoopStateOnSuccess({ consecutiveFailures: 5, consecutiveBlocked: 5, lastFailureBlocked: true, consecutiveNonBlockedFailures: 5 }, true);
  assert.equal(r.readinessChanged, true);
  assert.equal(r.state.consecutiveFailures, 0);
  assert.equal(r.state.consecutiveBlocked, 6);
});

test('runPollAttempt: blocked:true 를 반환하면 부분 성공으로 처리하고 outcome=partial', async () => {
  const outcomes = [];
  const readiness = [];
  const state = await runPollAttempt(
    async () => ({ blocked: true }),
    { consecutiveFailures: 5, consecutiveBlocked: 2, lastFailureBlocked: true, consecutiveNonBlockedFailures: 5 },
    (r) => readiness.push(r),
    (o) => outcomes.push(o)
  );
  assert.deepEqual(outcomes, ['partial']);
  assert.deepEqual(readiness, [true]);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.consecutiveBlocked, 3);
});

test('runPollAttempt: outcome 은 success / blocked / failed 로 보고된다', async () => {
  const { AntiBotBlockedError } = await import('../dist/monitor.js');
  const outcomes = [];
  const rec = (o) => outcomes.push(o);
  await runPollAttempt(async () => {}, { consecutiveFailures: 0 }, () => {}, rec);
  await captureLog(async () => {
    await runPollAttempt(async () => { throw new AntiBotBlockedError('x'); }, { consecutiveFailures: 0 }, () => {}, rec);
    await runPollAttempt(async () => { throw new Error('boom'); }, { consecutiveFailures: 0 }, () => {}, rec);
  });
  assert.deepEqual(outcomes, ['success', 'blocked', 'failed']);
});

test('selectPollPhase: 차단 실패 뒤 재시도는 steady, 비차단 실패는 startup 유지', () => {
  assert.equal(selectPollPhase(true, undefined), 'startup');
  assert.equal(selectPollPhase(true, false), 'startup');
  assert.equal(selectPollPhase(true, true), 'steady');
  assert.equal(selectPollPhase(false, undefined), 'steady');
  assert.equal(selectPollPhase(false, true), 'steady');
});

test('runPollAttempt: cancelled 는 상태·readiness·outcome 을 건드리지 않는다', async () => {
  const outcomes = [];
  const readiness = [];
  const before = { consecutiveFailures: 5, consecutiveBlocked: 2, lastFailureBlocked: true };
  const state = await runPollAttempt(
    async () => ({ cancelled: true }),
    before,
    (r) => readiness.push(r),
    (o) => outcomes.push(o)
  );
  assert.equal(state, before);
  assert.deepEqual(outcomes, []);
  assert.deepEqual(readiness, []);
});

const runFailures = async (kinds, initial = { consecutiveFailures: 0 }) => {
  const { AntiBotBlockedError } = await import('../dist/monitor.js');
  const readiness = [];
  let state = initial;
  await captureLog(async () => {
    for (const kind of kinds) {
      state = await runPollAttempt(
        async () => {
          throw kind === 'b' ? new AntiBotBlockedError('blocked') : new Error('boom');
        },
        state,
        (r) => readiness.push(r)
      );
    }
  });
  return { state, readiness };
};

test('readiness: 차단 5회 이상 연속이어도 내리지 않고 consecutiveFailures 는 전체를 센다', async () => {
  const { state, readiness } = await runFailures(['b', 'b', 'b', 'b', 'b', 'b']);
  assert.deepEqual(readiness, []);
  assert.equal(state.consecutiveFailures, 6);
  assert.equal(state.consecutiveBlocked, 6);
  assert.equal(state.consecutiveNonBlockedFailures, 0);
});

test('readiness: 비차단 5회 연속이면 5번째에 한 번 내린다', async () => {
  const { readiness } = await runFailures(['n', 'n', 'n', 'n']);
  assert.deepEqual(readiness, []);
  const r5 = await runFailures(['n', 'n', 'n', 'n', 'n']);
  assert.deepEqual(r5.readiness, [false]);
});

test('readiness: 차단은 비차단 연속 횟수를 늘리지도 끊지도 않는다', async () => {
  // n n b n b n n -> 비차단 5회 (차단이 끼어도 합산)
  const { state, readiness } = await runFailures(['n', 'n', 'b', 'n', 'b', 'n', 'n']);
  assert.equal(state.consecutiveNonBlockedFailures, 5);
  assert.equal(state.consecutiveFailures, 7);
  assert.deepEqual(readiness, [false]);
  // 차단만 4 + 비차단 4 = 8 실패여도 비차단 4 < 5 라 안 내림
  const mixed = await runFailures(['b', 'b', 'b', 'b', 'n', 'n', 'n', 'n']);
  assert.deepEqual(mixed.readiness, []);
});

test('readiness: 내려간 뒤 차단이 와도 유지(재호출 없음), 이후 성공하면 복구', async () => {
  const down = await runFailures(['n', 'n', 'n', 'n', 'n']);
  assert.deepEqual(down.readiness, [false]);
  const afterBlock = await runFailures(['b', 'b'], down.state);
  assert.deepEqual(afterBlock.readiness, []);
  const readiness = [];
  const recovered = await runPollAttempt(async () => {}, afterBlock.state, (r) => readiness.push(r));
  assert.deepEqual(readiness, [true]);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.consecutiveNonBlockedFailures ?? 0, 0);
});

test('readiness: 내려간 뒤 부분 성공도 복구시키고, 차단만 있던 뒤 성공은 markReady 를 건드리지 않는다', async () => {
  const down = await runFailures(['n', 'n', 'n', 'n', 'n']);
  const readiness = [];
  await runPollAttempt(async () => ({ blocked: true }), down.state, (r) => readiness.push(r));
  assert.deepEqual(readiness, [true]);

  const blockedOnly = await runFailures(['b', 'b', 'b']);
  const r2 = [];
  await runPollAttempt(async () => {}, blockedOnly.state, (r) => r2.push(r));
  assert.deepEqual(r2, []);
});

test('incompleteCycleError: technicalAbort 사이클은 비차단 실패로 집계되고 성공 지표를 건드리지 않는다', async () => {
  assert.equal(incompleteCycleError({ technicalAbort: false }), undefined);
  const err = incompleteCycleError({ technicalAbort: true });
  assert.ok(err instanceof Error);

  const outcomes = [];
  const state = await captureLog(() =>
    runPollAttempt(
      async () => {
        throw incompleteCycleError({ technicalAbort: true });
      },
      { consecutiveFailures: 0 },
      () => {},
      (o) => outcomes.push(o)
    )
  ).then((r) => r.result);
  assert.deepEqual(outcomes, ['failed']);
  assert.equal(state.consecutiveNonBlockedFailures, 1);
  assert.equal(state.lastFailureBlocked, false);
  assert.equal(computeNextWaitMs(state, waitConfig), 1000);
});
