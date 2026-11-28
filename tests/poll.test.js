import assert from 'node:assert/strict';
import test from 'node:test';

import { pollOnce } from '../dist/app/poll.js';

const makeConfig = (overrides = {}) => ({
  boardUrl: 'https://www.fmkorea.com/hotdeal',
  boardUrls: ['https://www.fmkorea.com/hotdeal'],
  crawlMode: 'http',
  requestIntervalMs: 1000,
  requestTimeoutMs: 5000,
  maxPagesPerPoll: 1,
  maxItemsPerPoll: 30,
  startupMaxPagesPerPoll: 1,
  startupMaxItemsPerPoll: 30,
  seenStateFile: '',
  useFileState: false,
  useRedisState: false,
  redisKeyPrefix: 'hotdeal:seen:',
  redisTtlSeconds: 604800,
  stateBackend: 'memory',
  dynamoTableName: 'hotdeal-seen-posts',
  dynamoTtlSeconds: 604800,
  leaderElectionEnabled: false,
  leaderElectionLeaseName: 'test',
  leaderElectionNamespace: 'default',
  leaderElectionIdentity: 'test',
  leaderElectionLeaseDurationSeconds: 30,
  leaderElectionRenewIntervalMs: 10000,
  logLevel: 'info',
  pollOnce: true,
  userAgent: 'test-agent',
  playwrightHeadless: true,
  playwrightNavigationTimeoutMs: 15000,
  playwrightWaitAfterLoadMs: 900,
  enableLegacyDomFallbackScrape: false,
  keywords: ['삼다수'],
  notifier: {
    dryRun: true,
    targets: [],
  },
  ...overrides,
});

/** Minimal in-memory StateStore mock implementing the interface */
const createMockStore = () => {
  const seen = new Set();
  return {
    persistsOnWrite: false,
    backendName: 'mock',
    load: async () => {},
    save: async () => {},
    has: async (id) => seen.has(id),
    add: async (id) => { seen.add(id); },
    claim: async (id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
    unclaim: async (id) => { seen.delete(id); },
    close: async () => {},
    _seen: seen,
  };
};

test('pollOnce returns cycle result with fresh posts in dry-run', async () => {
  const html = `
    <html><body>
      <a href="https://www.fmkorea.com/12345">삼다수 특가 이벤트</a>
    </body></html>
  `;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const config = makeConfig();
    const store = createMockStore();
    const result = await pollOnce(config, store);

    assert.strictEqual(result.candidateCount, 1);
    assert.strictEqual(result.freshCount, 1);
    assert.strictEqual(result.dryRunPostCount, 1);
    assert.strictEqual(result.notifiedPostCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pollOnce skips already claimed posts', async () => {
  const html = `
    <html><body>
      <a href="https://www.fmkorea.com/12345">삼다수 특가</a>
    </body></html>
  `;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const config = makeConfig();
    const store = createMockStore();

    // First poll claims the post
    const result1 = await pollOnce(config, store);
    assert.strictEqual(result1.freshCount, 1);

    // Second poll skips the already-claimed post
    const result2 = await pollOnce(config, store);
    assert.strictEqual(result2.freshCount, 0);
    assert.strictEqual(result2.skippedAlreadyProcessedCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pollOnce claims are released on unclaim for retry', async () => {
  const store = createMockStore();
  await store.claim('post-1');
  assert.strictEqual(await store.claim('post-1'), false);
  await store.unclaim('post-1');
  assert.strictEqual(await store.claim('post-1'), true);
});

test('pollOnce: 차단 부분 성공이면 blocked:true 로 알림 처리까지 하고, 메트릭을 올린다', async () => {
  const { metrics } = await import('../dist/metrics.js');
  metrics.reset();
  const html = '<html><body><a href="https://www.fmkorea.com/12345">삼다수 특가 이벤트</a></body></html>';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes('mid=secured')
      ? new Response('<html><body>에펨코리아 보안 시스템</body></html>', { status: 200 })
      : new Response(html, { status: 200 });
  try {
    const config = makeConfig({
      boardUrls: ['https://www.fmkorea.com/index.php?mid=ok', 'https://www.fmkorea.com/index.php?mid=secured'],
      abortOnBlock: true,
      boardMirrorFallback: false,
      ddosCheckCandidate: false,
    });
    const result = await pollOnce(config, createMockStore());
    assert.strictEqual(result.blocked, true);
    assert.strictEqual(result.fetchedCount, 1);
    assert.strictEqual(result.freshCount, 1);
    assert.strictEqual(metrics.get('hotdeal_posts_fetched_total'), 1);
    // dry-run 은 alerts_total 에 세지 않는다
    assert.strictEqual(metrics.get('hotdeal_alerts_total', { result: 'sent' }), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pollOnce: technicalAbort 가 결과로 전파되고 받은 글은 처리된다', async () => {
  const { __testing } = await import('../dist/monitor.js');
  __testing.setPlaywrightInner(async (url) =>
    url.includes('mid=ok')
      ? { body: '<html><body><a href="https://www.fmkorea.com/12345">삼다수 특가 이벤트</a></body></html>', note: 'ok', blocked: false }
      : { note: 'deadline', blocked: false, deadlineExceeded: true }
  );
  try {
    const config = makeConfig({
      crawlMode: 'playwright',
      boardUrls: ['https://www.fmkorea.com/index.php?mid=ok', 'https://www.fmkorea.com/index.php?mid=dead'],
      boardMirrorFallback: false,
      ddosCheckCandidate: false,
      playwrightChallengeWaitMs: 0,
    });
    const store = createMockStore();
    const result = await pollOnce(config, store);
    assert.strictEqual(result.technicalAbort, true);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.freshCount, 1);
    assert.ok(store._seen.has('fmkorea-post:12345'));
  } finally {
    __testing.setPlaywrightInner(undefined);
  }
});
