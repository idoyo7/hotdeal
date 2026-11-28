import assert from 'node:assert/strict';
import test from 'node:test';

import { LeaderElector } from '../dist/leaderElection.js';

const makeElector = (onLeadershipChange) =>
  new LeaderElector({
    enabled: true,
    leaseName: 'l',
    namespace: 'n',
    identity: 'me',
    leaseDurationSeconds: 30,
    renewIntervalMs: 10000,
    onLeadershipChange,
  });

const quiet = (fn) => {
  const orig = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try {
    return fn();
  } finally {
    [console.log, console.warn, console.error] = orig;
  }
};

test('onLeadershipChange: 획득·상실·반납 시점에만 호출된다(상태가 같으면 호출 안 함)', () => {
  const calls = [];
  const e = makeElector((v) => calls.push(v));
  quiet(() => {
    e.setLeaderState(false, 'other', 'standby_observed');
    e.setLeaderState(true, 'me', 'lease_create');
    e.setLeaderState(true, 'me', 'lease_renew');
    e.setLeaderState(false, 'other', 'lease_conflict');
    e.setLeaderState(false, 'other', 'standby_observed');
    e.setLeaderState(true, 'me', 'lease_renew');
    e.setLeaderState(false, '', 'shutdown_release');
  });
  assert.deepEqual(calls, [true, false, true, false]);
  assert.equal(e.hasLeadership(), false);
});

test('onLeadershipChange: 콜백이 던져도 리더 상태 전이는 유지된다', () => {
  const e = makeElector(() => {
    throw new Error('boom');
  });
  quiet(() => e.setLeaderState(true, 'me', 'lease_create'));
  assert.equal(e.hasLeadership(), true);
});
