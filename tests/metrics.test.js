import assert from 'node:assert/strict';
import test from 'node:test';

import { createMetricsRegistry, startMetricsServer } from '../dist/metrics.js';

test('render: 모든 메트릭/라벨 조합이 0으로 미리 초기화된다', () => {
  const m = createMetricsRegistry();
  const out = m.render();
  for (const result of ['success', 'partial', 'blocked', 'failed']) {
    assert.match(out, new RegExp(`^hotdeal_poll_total\\{result="${result}"\\} 0$`, 'm'));
  }
  for (const result of ['sent', 'failed']) {
    assert.match(out, new RegExp(`^hotdeal_alerts_total\\{result="${result}"\\} 0$`, 'm'));
  }
  for (const outcome of ['passed', 'timeout']) {
    assert.match(out, new RegExp(`^hotdeal_challenge_total\\{outcome="${outcome}"\\} 0$`, 'm'));
  }
  for (const name of [
    'hotdeal_is_leader',
    'hotdeal_last_success_timestamp_seconds',
    'hotdeal_consecutive_blocked',
    'hotdeal_consecutive_failures',
    'hotdeal_posts_fetched_total',
    'hotdeal_board_fetch_failed_total',
    'hotdeal_next_poll_timestamp_seconds',
  ]) {
    assert.match(out, new RegExp(`^${name} 0$`, 'm'));
  }
  assert.match(out, /^hotdeal_process_start_time_seconds [1-9]\d+$/m);
  assert.match(out, /^# TYPE hotdeal_poll_total counter$/m);
  assert.match(out, /^# TYPE hotdeal_is_leader gauge$/m);
  assert.match(out, /^# HELP hotdeal_poll_total .+$/m);
  assert.ok(out.endsWith('\n'));
});

test('inc/set 이 렌더에 반영되고 reset 이 되돌린다', () => {
  const m = createMetricsRegistry();
  m.inc('hotdeal_poll_total', { result: 'partial' });
  m.inc('hotdeal_posts_fetched_total', {}, 36);
  m.set('hotdeal_consecutive_blocked', 3);
  const out = m.render();
  assert.match(out, /^hotdeal_poll_total\{result="partial"\} 1$/m);
  assert.match(out, /^hotdeal_posts_fetched_total 36$/m);
  assert.match(out, /^hotdeal_consecutive_blocked 3$/m);
  m.reset();
  assert.equal(m.get('hotdeal_poll_total', { result: 'partial' }), 0);
  assert.equal(m.get('hotdeal_posts_fetched_total'), 0);
});

test('알 수 없는 시리즈는 예외', () => {
  const m = createMetricsRegistry();
  assert.throws(() => m.inc('hotdeal_poll_total', { result: 'nope' }));
  assert.throws(() => m.set('nope', 1));
});

test('startMetricsServer: GET /metrics 는 200 text format, 그 외는 404', async () => {
  const m = createMetricsRegistry();
  m.inc('hotdeal_poll_total', { result: 'success' });
  const srv = await startMetricsServer(0, m);
  assert.ok(srv);
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
    assert.match(await res.text(), /^hotdeal_poll_total\{result="success"\} 1$/m);
    const nf = await fetch(`http://127.0.0.1:${srv.port}/other`);
    assert.equal(nf.status, 404);
    await nf.text();
  } finally {
    await srv.close();
  }
});

test('startMetricsServer: 포트 충돌이면 undefined 를 돌려주고 던지지 않는다', async () => {
  const m = createMetricsRegistry();
  const first = await startMetricsServer(0, m);
  try {
    const originalWarn = console.warn;
    console.warn = () => {};
    let second;
    try {
      second = await startMetricsServer(first.port, m);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(second, undefined);
  } finally {
    await first.close();
  }
});

test('startMetricsServer: 범위 밖 포트는 던지지 않고 undefined', async () => {
  const m = createMetricsRegistry();
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (const port of [70000, -1, 1.5, Number.NaN]) {
      assert.equal(await startMetricsServer(port, m), undefined);
    }
  } finally {
    console.warn = originalWarn;
  }
});
