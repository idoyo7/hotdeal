import assert from 'node:assert/strict';
import test from 'node:test';

import { parse, serialize } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

import {
  AntiBotBlockedError,
  collectUrlCandidates,
  computeRequestDelayMs,
  deriveBoardMirrors,
  fetchLatestPosts,
  findMatchingPosts,
  waitForChallengeToClear,
  extractChallengeSnippet,
  loadBoundedHtml,
  raceWithDeadline,
  DeadlineExceededError,
  __testing,
} from '../dist/monitor.js';

const makePost = (title, hoursAgo, hasDate = true) => ({
  title,
  link: `https://www.fmkorea.com/post-${title}`,
  id: `id:${title}`,
  publishedAt: hasDate
    ? new Date(Date.now() - hoursAgo * 60 * 60_000).toISOString()
    : undefined,
});

test('findMatchingPosts matches titles by configured keywords', () => {
  const posts = [
    makePost('삼다수 사은품 증정', 1),
    makePost('제주 삼-다-수 특가', 1),
    makePost('CPU 할인 이벤트', 1),
    makePost('RTX 4080 오픈딜', 1),
  ];

  const matched = findMatchingPosts(posts, ['삼다수', 'rtx']);

  assert.deepStrictEqual(
    matched.map((post) => post.id),
    ['id:삼다수 사은품 증정', 'id:제주 삼-다-수 특가', 'id:RTX 4080 오픈딜'],
  );
});

test('findMatchingPosts includes posts regardless of publishedAt', () => {
  const posts = [
    makePost('삼다수 오늘의 특가', 2),
    makePost('삼다수 2주 전 소식', 48),
    { ...makePost('삼다수 무기한 게시글', 0), publishedAt: 'not-a-date' },
    { title: '삼다수 날짜없음', link: 'https://www.fmkorea.com/post-nodate', id: 'id:nodate' },
    makePost('일반 특가', 1),
  ];

  const matched = findMatchingPosts(posts, ['삼다수']);

  assert.strictEqual(matched.length, 4);
  assert.deepStrictEqual(matched.map((post) => post.id), [
    'id:삼다수 오늘의 특가',
    'id:삼다수 2주 전 소식',
    'id:삼다수 무기한 게시글',
    'id:nodate',
  ]);
});

test('fetchLatestPosts prefers descriptive title over vote-count anchor for same post id', async () => {
  const originalFetch = globalThis.fetch;
  const html = `
    <html><body>
      <a href="https://www.fmkorea.com/9564843258">추천 6</a>
      <a class="hotdeal_var8Y" href="https://www.fmkorea.com/9564843258">제주삼다수 그린 무라벨 2L 18개 [58]</a>
    </body></html>
  `;

  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const { posts } = await fetchLatestPosts({
      boardUrl: 'https://www.fmkorea.com/index.php?mid=hotdeal&page=2',
      boardUrls: ['https://www.fmkorea.com/index.php?mid=hotdeal&page=2'],
      crawlMode: 'http',
      requestIntervalMs: 1000,
      requestTimeoutMs: 5000,
      maxPagesPerPoll: 1,
      maxItemsPerPoll: 30,
      startupMaxPagesPerPoll: 1,
      startupMaxItemsPerPoll: 30,
      seenStateFile: './seen.json',
      useFileState: false,
      useRedisState: false,
      redisUrl: undefined,
      redisKeyPrefix: 'hotdeal:seen:',
      redisTtlSeconds: 604800,
      leaderElectionEnabled: false,
      leaderElectionLeaseName: 'test',
      leaderElectionNamespace: 'default',
      leaderElectionIdentity: 'test-pod',
      leaderElectionLeaseDurationSeconds: 45,
      leaderElectionRenewIntervalMs: 10000,
      logLevel: 'info',
      pollOnce: true,
      userAgent: 'test-agent',
      playwrightWsEndpoint: undefined,
      playwrightExecutablePath: undefined,
      playwrightHeadless: true,
      playwrightNavigationTimeoutMs: 15000,
      playwrightWaitAfterLoadMs: 1500,
      postSelector: undefined,
      linkSelector: undefined,
      titleSelector: undefined,
      enableLegacyDomFallbackScrape: false,
      keywords: ['삼다수'],
      notifier: {
        slackWebhookUrl: undefined,
        telegramBotToken: undefined,
        telegramChatId: undefined,
        discordWebhookUrl: undefined,
        targets: [],
        dryRun: true,
      },
    });

    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].title, '제주삼다수 그린 무라벨 2L 18개 [58]');
    assert.strictEqual(posts[0].link, 'https://www.fmkorea.com/9564843258');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts treats plain and trending FMKorea URLs as the same post', async () => {
  const originalFetch = globalThis.fetch;
  const html = `
    <html><body>
      <a href="https://www.fmkorea.com/9695144650">추천 6</a>
      <a href="https://www.fmkorea.com/index.php?mid=hotdeal&sort_index=pop&order_type=desc&document_srl=9695144650&listStyle=webzine">기글 특가 원문 제목</a>
    </body></html>
  `;

  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const { posts } = await fetchLatestPosts({
      boardUrl: 'https://www.fmkorea.com/index.php?mid=hotdeal&page=2',
      boardUrls: ['https://www.fmkorea.com/index.php?mid=hotdeal&page=2'],
      crawlMode: 'http',
      requestIntervalMs: 1000,
      requestTimeoutMs: 5000,
      maxPagesPerPoll: 1,
      maxItemsPerPoll: 30,
      startupMaxPagesPerPoll: 1,
      startupMaxItemsPerPoll: 30,
      seenStateFile: './seen.json',
      useFileState: false,
      useRedisState: false,
      redisUrl: undefined,
      redisKeyPrefix: 'hotdeal:seen:',
      redisTtlSeconds: 604800,
      stateBackend: 'memory',
      dynamoTableName: 'hotdeal-seen-posts',
      dynamoTtlSeconds: 604800,
      dynamoRegion: undefined,
      leaderElectionEnabled: false,
      leaderElectionLeaseName: 'test',
      leaderElectionNamespace: 'default',
      leaderElectionIdentity: 'test-pod',
      leaderElectionLeaseDurationSeconds: 45,
      leaderElectionRenewIntervalMs: 10000,
      logLevel: 'info',
      pollOnce: true,
      userAgent: 'test-agent',
      playwrightWsEndpoint: undefined,
      playwrightExecutablePath: undefined,
      playwrightHeadless: true,
      playwrightNavigationTimeoutMs: 15000,
      playwrightWaitAfterLoadMs: 1500,
      postSelector: undefined,
      linkSelector: undefined,
      titleSelector: undefined,
      enableLegacyDomFallbackScrape: false,
      keywords: ['기글'],
      notifier: {
        slackWebhookUrl: undefined,
        telegramBotToken: undefined,
        telegramChatId: undefined,
        discordWebhookUrl: undefined,
        targets: [],
        dryRun: true,
      },
    });

    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].id, 'fmkorea-post:9695144650');
    assert.strictEqual(posts[0].title, '기글 특가 원문 제목');
    assert.strictEqual(posts[0].link, 'https://www.fmkorea.com/9695144650');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts legacy DOM fallback is disabled by default', async () => {
  const originalFetch = globalThis.fetch;
  const html = `
    <html><body>
      <div class="subject-link">구식 fallback 경로 제목<a href="https://www.fmkorea.com/9564843999"></a></div>
    </body></html>
  `;

  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    await assert.rejects(
      fetchLatestPosts({
        boardUrl: 'https://www.fmkorea.com/index.php?mid=hotdeal&page=2',
        boardUrls: ['https://www.fmkorea.com/index.php?mid=hotdeal&page=2'],
        crawlMode: 'http',
        requestIntervalMs: 1000,
        requestTimeoutMs: 5000,
        maxPagesPerPoll: 1,
        maxItemsPerPoll: 30,
        startupMaxPagesPerPoll: 1,
        startupMaxItemsPerPoll: 30,
        seenStateFile: './seen.json',
        useFileState: false,
        useRedisState: false,
        redisUrl: undefined,
        redisKeyPrefix: 'hotdeal:seen:',
        redisTtlSeconds: 604800,
        leaderElectionEnabled: false,
        leaderElectionLeaseName: 'test',
        leaderElectionNamespace: 'default',
        leaderElectionIdentity: 'test-pod',
        leaderElectionLeaseDurationSeconds: 45,
        leaderElectionRenewIntervalMs: 10000,
        logLevel: 'info',
        pollOnce: true,
        userAgent: 'test-agent',
        playwrightWsEndpoint: undefined,
        playwrightExecutablePath: undefined,
        playwrightHeadless: true,
        playwrightNavigationTimeoutMs: 15000,
        playwrightWaitAfterLoadMs: 1500,
        postSelector: undefined,
        linkSelector: undefined,
        titleSelector: undefined,
        enableLegacyDomFallbackScrape: false,
        keywords: ['삼다수'],
        notifier: {
          slackWebhookUrl: undefined,
          telegramBotToken: undefined,
          telegramChatId: undefined,
          discordWebhookUrl: undefined,
          targets: [],
          dryRun: true,
        },
      }),
      /No valid board content found/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts rejects listing-page links that never resolve to a post id', async () => {
  const originalFetch = globalThis.fetch;
  const html = `
    <html><body>
      <a href="https://m.fmkorea.com/hotdeal">8. 삼다수 -1</a>
      <a href="https://www.fmkorea.com/10277559350">삼다수 정상 게시글</a>
    </body></html>
  `;

  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const { posts } = await fetchLatestPosts({
      boardUrl: 'https://www.fmkorea.com/index.php?mid=hotdeal&page=2',
      boardUrls: ['https://www.fmkorea.com/index.php?mid=hotdeal&page=2'],
      crawlMode: 'http',
      requestIntervalMs: 1000,
      requestTimeoutMs: 5000,
      maxPagesPerPoll: 1,
      maxItemsPerPoll: 30,
      startupMaxPagesPerPoll: 1,
      startupMaxItemsPerPoll: 30,
      seenStateFile: './seen.json',
      useFileState: false,
      useRedisState: false,
      redisUrl: undefined,
      redisKeyPrefix: 'hotdeal:seen:',
      redisTtlSeconds: 604800,
      leaderElectionEnabled: false,
      leaderElectionLeaseName: 'test',
      leaderElectionNamespace: 'default',
      leaderElectionIdentity: 'test-pod',
      leaderElectionLeaseDurationSeconds: 45,
      leaderElectionRenewIntervalMs: 10000,
      logLevel: 'info',
      pollOnce: true,
      userAgent: 'test-agent',
      playwrightWsEndpoint: undefined,
      playwrightExecutablePath: undefined,
      playwrightHeadless: true,
      playwrightNavigationTimeoutMs: 15000,
      playwrightWaitAfterLoadMs: 1500,
      postSelector: undefined,
      linkSelector: undefined,
      titleSelector: undefined,
      enableLegacyDomFallbackScrape: false,
      keywords: ['삼다수'],
      notifier: {
        slackWebhookUrl: undefined,
        telegramBotToken: undefined,
        telegramChatId: undefined,
        discordWebhookUrl: undefined,
        targets: [],
        dryRun: true,
      },
    });

    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].id, 'fmkorea-post:10277559350');
    assert.strictEqual(posts[0].link, 'https://www.fmkorea.com/10277559350');
    assert.ok(!posts.some((post) => post.link === 'https://m.fmkorea.com/hotdeal'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts legacy DOM fallback works only when enabled', async () => {
  const originalFetch = globalThis.fetch;
  const html = `
    <html><body>
      <div class="subject-link">구식 fallback 경로 제목<a href="https://www.fmkorea.com/9564843999"></a></div>
    </body></html>
  `;

  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const { posts } = await fetchLatestPosts({
      boardUrl: 'https://www.fmkorea.com/index.php?mid=hotdeal&page=2',
      boardUrls: ['https://www.fmkorea.com/index.php?mid=hotdeal&page=2'],
      crawlMode: 'http',
      requestIntervalMs: 1000,
      requestTimeoutMs: 5000,
      maxPagesPerPoll: 1,
      maxItemsPerPoll: 30,
      startupMaxPagesPerPoll: 1,
      startupMaxItemsPerPoll: 30,
      seenStateFile: './seen.json',
      useFileState: false,
      useRedisState: false,
      redisUrl: undefined,
      redisKeyPrefix: 'hotdeal:seen:',
      redisTtlSeconds: 604800,
      leaderElectionEnabled: false,
      leaderElectionLeaseName: 'test',
      leaderElectionNamespace: 'default',
      leaderElectionIdentity: 'test-pod',
      leaderElectionLeaseDurationSeconds: 45,
      leaderElectionRenewIntervalMs: 10000,
      logLevel: 'info',
      pollOnce: true,
      userAgent: 'test-agent',
      playwrightWsEndpoint: undefined,
      playwrightExecutablePath: undefined,
      playwrightHeadless: true,
      playwrightNavigationTimeoutMs: 15000,
      playwrightWaitAfterLoadMs: 1500,
      postSelector: undefined,
      linkSelector: undefined,
      titleSelector: undefined,
      enableLegacyDomFallbackScrape: true,
      keywords: ['삼다수'],
      notifier: {
        slackWebhookUrl: undefined,
        telegramBotToken: undefined,
        telegramChatId: undefined,
        discordWebhookUrl: undefined,
        targets: [],
        dryRun: true,
      },
    });

    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].id, 'fmkorea-post:9564843999');
    assert.strictEqual(posts[0].title, '구식 fallback 경로 제목');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- 2차 개선: 크롤 계층 로깅 / 보드별 상한 / ddosCheckOnly 오탐 ---

const captureLog = async (run) => {
  const captured = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => captured.push(args.join(' '));
  console.warn = (...args) => captured.push(args.join(' '));

  try {
    const result = await run();
    return { captured, result };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
};

const parsedLogs = (captured) =>
  captured.map((line) => JSON.parse(line));

const baseTestConfig = (boardUrls, overrides = {}) => ({
  boardUrl: boardUrls[0],
  boardUrls,
  crawlMode: 'http',
  requestIntervalMs: 1000,
  requestTimeoutMs: 5000,
  requestDelayMs: 0,
  requestDelayJitterMs: 0,
  requestIntervalJitterMs: 0,
  abortOnBlock: false,
  blockCooldownBaseMs: 600000,
  blockCooldownMaxMs: 3600000,
  boardMirrorFallback: true,
  ddosCheckCandidate: true,
  maxPagesPerPoll: 1,
  maxItemsPerPoll: 30,
  startupMaxPagesPerPoll: 1,
  startupMaxItemsPerPoll: 30,
  seenStateFile: './seen.json',
  useFileState: false,
  useRedisState: false,
  redisUrl: undefined,
  redisKeyPrefix: 'hotdeal:seen:',
  redisTtlSeconds: 604800,
  stateBackend: 'memory',
  dynamoTableName: 'hotdeal-seen-posts',
  dynamoTtlSeconds: 604800,
  dynamoRegion: undefined,
  leaderElectionEnabled: false,
  leaderElectionLeaseName: 'test',
  leaderElectionNamespace: 'default',
  leaderElectionIdentity: 'test-pod',
  leaderElectionLeaseDurationSeconds: 45,
  leaderElectionRenewIntervalMs: 10000,
  logLevel: 'info',
  pollOnce: true,
  userAgent: 'test-agent',
  playwrightWsEndpoint: undefined,
  playwrightExecutablePath: undefined,
  playwrightHeadless: true,
  playwrightNavigationTimeoutMs: 15000,
  playwrightWaitAfterLoadMs: 1500,
  postSelector: undefined,
  linkSelector: undefined,
  titleSelector: undefined,
  enableLegacyDomFallbackScrape: false,
  keywords: [],
  notifier: {
    slackWebhookUrl: undefined,
    telegramBotToken: undefined,
    telegramChatId: undefined,
    discordWebhookUrl: undefined,
    targets: [],
    dryRun: true,
  },
  ...overrides,
});

const makeBoardHtml = (basePostId, count, label) => {
  const anchors = [];
  for (let i = 0; i < count; i += 1) {
    anchors.push(`<a href="https://www.fmkorea.com/${basePostId + i}">${label} 특가 ${i}</a>`);
  }
  return `<html><body>${anchors.join('\n')}</body></html>`;
};

test('fetchLatestPosts logs monitor.fetch.board once per board with url/postCount/durationMs/usedMirror/blocked', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrl = 'https://www.fmkorea.com/index.php?mid=hotdeal&page=1';
  globalThis.fetch = async () =>
    new Response(makeBoardHtml(9000000, 2, '단일보드'), { status: 200 });

  try {
    const config = baseTestConfig([boardUrl]);
    const { captured, result: posts } = await captureLog(async () => (await fetchLatestPosts(config)).posts);

    assert.strictEqual(posts.length, 2);

    const boardLogs = parsedLogs(captured).filter(
      (entry) => entry.event === 'monitor.fetch.board'
    );
    assert.strictEqual(boardLogs.length, 1);
    assert.strictEqual(boardLogs[0].url, boardUrl);
    assert.strictEqual(boardLogs[0].postCount, 2);
    assert.strictEqual(typeof boardLogs[0].durationMs, 'number');
    assert.strictEqual(boardLogs[0].usedMirror, false);
    assert.strictEqual(boardLogs[0].blocked, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts logs monitor.fetch.blocked with a marker and reports blocked:true on that board', async () => {
  const originalFetch = globalThis.fetch;
  const blockedHtml = '<html><body>에펨코리아 보안 시스템에 의해 접속이 제한되었습니다</body></html>';
  const okBoardUrl = 'https://www.fmkorea.com/index.php?mid=okboard';
  const blockedBoardUrl = 'https://www.fmkorea.com/index.php?mid=securedboard';

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('mid=okboard')) {
      return new Response(makeBoardHtml(9100000, 1, '정상보드'), { status: 200 });
    }
    return new Response(blockedHtml, { status: 200 });
  };

  try {
    const config = baseTestConfig([blockedBoardUrl, okBoardUrl]);
    const { captured, result: posts } = await captureLog(async () => (await fetchLatestPosts(config)).posts);

    assert.strictEqual(posts.length, 1);

    const parsed = parsedLogs(captured);
    const blockedWarnings = parsed.filter((entry) => entry.event === 'monitor.fetch.blocked');
    assert.ok(blockedWarnings.length > 0, 'monitor.fetch.blocked 로그가 최소 1건 있어야 한다');
    assert.ok(
      blockedWarnings.every((entry) => entry.marker === '에펨코리아 보안 시스템'),
      'marker 필드가 실제로 판정에 쓰인 문구를 담아야 한다'
    );
    assert.ok(blockedWarnings.every((entry) => typeof entry.url === 'string' && entry.url.length > 0));

    const boardLogs = parsed.filter((entry) => entry.event === 'monitor.fetch.board');
    const blockedBoardLog = boardLogs.find((entry) => entry.url === blockedBoardUrl);
    const okBoardLog = boardLogs.find((entry) => entry.url === okBoardUrl);
    assert.strictEqual(blockedBoardLog.blocked, true);
    assert.strictEqual(blockedBoardLog.postCount, 0);
    assert.strictEqual(okBoardLog.blocked, false);
    assert.strictEqual(okBoardLog.postCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts does not treat a normal page reflecting its own ddosCheckOnly URL as blocked', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrl = 'https://www.fmkorea.com/index.php?mid=hotdeal&ddosCheckOnly=1';
  // 정상 게시판 페이지가 canonical 링크로 자기 요청 URL(ddosCheckOnly=1 포함)을 되돌려주는 경우
  const html = `
    <html><head><link rel="canonical" href="${boardUrl}"></head>
    <body>${makeBoardHtml(9200000, 1, '정상')}</body></html>
  `;
  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const config = baseTestConfig([boardUrl]);
    const { posts } = await fetchLatestPosts(config);
    assert.strictEqual(posts.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts still treats a genuine anti-bot page as blocked', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrl = 'https://www.fmkorea.com/index.php?mid=hotdeal';
  const html = '<html><body>에펨코리아 보안 시스템 - 수동 접속 갱신이 필요합니다 (ddosCheckOnly)</body></html>';
  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const config = baseTestConfig([boardUrl]);
    await assert.rejects(fetchLatestPosts(config), /No valid board content found/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const countByLinkPrefix = (posts, prefix) =>
  posts.filter((post) => post.link.includes(`fmkorea.com/${prefix}`)).length;

test('fetchLatestPosts round-robins the shared per-poll cap so equal boards split evenly', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrls = [
    'https://www.fmkorea.com/index.php?mid=board1',
    'https://www.fmkorea.com/index.php?mid=board2',
    'https://www.fmkorea.com/index.php?mid=board3',
  ];

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('mid=board1')) {
      return new Response(makeBoardHtml(1000000, 40, '보드1'), { status: 200 });
    }
    if (target.includes('mid=board2')) {
      return new Response(makeBoardHtml(2000000, 40, '보드2'), { status: 200 });
    }
    return new Response(makeBoardHtml(3000000, 40, '보드3'), { status: 200 });
  };

  try {
    const config = baseTestConfig(boardUrls, { maxItemsPerPoll: 30 });
    const { captured, result: posts } = await captureLog(async () => (await fetchLatestPosts(config)).posts);

    assert.strictEqual(posts.length, 30);
    assert.strictEqual(countByLinkPrefix(posts, '1'), 10, '보드1이 정확히 10건이어야 한다');
    assert.strictEqual(countByLinkPrefix(posts, '2'), 10, '보드2가 정확히 10건이어야 한다');
    assert.strictEqual(countByLinkPrefix(posts, '3'), 10, '보드3이 정확히 10건이어야 한다');

    const truncated = parsedLogs(captured).filter(
      (entry) => entry.event === 'monitor.fetch.truncated'
    );
    assert.strictEqual(truncated.length, 1);
    assert.strictEqual(truncated[0].limit, 30);
    assert.strictEqual(truncated[0].collected, 120);
    assert.strictEqual(truncated[0].dropped, 90);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts lets later boards use the slots an earlier board could not fill', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrls = [
    'https://www.fmkorea.com/index.php?mid=board1',
    'https://www.fmkorea.com/index.php?mid=board2',
    'https://www.fmkorea.com/index.php?mid=board3',
  ];

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('mid=board1')) {
      return new Response(makeBoardHtml(1000000, 5, '보드1'), { status: 200 });
    }
    if (target.includes('mid=board2')) {
      return new Response(makeBoardHtml(2000000, 40, '보드2'), { status: 200 });
    }
    return new Response(makeBoardHtml(3000000, 40, '보드3'), { status: 200 });
  };

  try {
    const config = baseTestConfig(boardUrls, { maxItemsPerPoll: 30 });
    const { posts } = await fetchLatestPosts(config);
    assert.strictEqual(posts.length, 30, '보드1이 못 채운 슬롯을 뒤 보드가 채워 총 30건이어야 한다');
    assert.strictEqual(
      countByLinkPrefix(posts, '1'),
      5,
      '보드1의 5건은 상한 계산과 무관하게 전부 포함돼야 한다'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 프로덕션 회귀: m.fmkorea.com/hotdeal(22건) + www.fmkorea.com/hotdeal(8건) +
// 먹거리 카테고리(0건), limit=30 에서 순차 하드컷(ceil(30/3)=10)이 보드1을
// 22건 중 10건으로 잘라 12건을 근거 없이 버렸다. collected(30)==limit(30)인데
// dropped=12 가 나온 사고였다 — 라운드로빈으로 두 보드의 수확분이 전부 살아야 한다.
test('fetchLatestPosts does not drop posts when total collected already fits under the limit', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrls = [
    'https://m.fmkorea.com/hotdeal',
    'https://www.fmkorea.com/hotdeal',
    'https://www.fmkorea.com/index.php?mid=hotdeal&category=1196844726',
  ];

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('category=1196844726')) {
      return new Response('<html><body>no posts here</body></html>', { status: 200 });
    }
    if (target.startsWith('https://m.fmkorea.com/hotdeal')) {
      return new Response(makeBoardHtml(1000000, 22, '모바일보드'), { status: 200 });
    }
    return new Response(makeBoardHtml(2000000, 8, '데스크톱보드'), { status: 200 });
  };

  try {
    const config = baseTestConfig(boardUrls, { maxItemsPerPoll: 30 });
    const { captured, result: posts } = await captureLog(async () => (await fetchLatestPosts(config)).posts);

    assert.strictEqual(posts.length, 30, '수확한 22+8건이 상한 30 안에 다 들어가야 한다');
    assert.strictEqual(countByLinkPrefix(posts, '1'), 22, '보드1의 22건이 전부 살아야 한다');
    assert.strictEqual(countByLinkPrefix(posts, '2'), 8, '보드2의 8건이 전부 살아야 한다');

    const truncated = parsedLogs(captured).filter(
      (entry) => entry.event === 'monitor.fetch.truncated'
    );
    assert.strictEqual(
      truncated.length,
      0,
      'collected(30)==limit(30)이면 아무것도 잘리지 않았으니 truncated 로그가 없어야 한다'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 카테고리 보드의 글 링크는 쿼리에 category= 가 들어 있다. 예전에는 정규화 전 URL 에
// 'category' 토큰 검사를 적용해 글을 전부 버리고 사이드 링크만 돌려줬다.
test('fetchLatestPosts parses category board posts whose hrefs carry category= and ignores tab links', async () => {
  const originalFetch = globalThis.fetch;
  const boardUrl = 'https://www.fmkorea.com/index.php?mid=hotdeal&category=1196844726&listStyle=webzine';
  const items = [];
  for (let i = 0; i < 5; i += 1) {
    items.push(
      `<li class="li"><h3 class="title"><a href="/index.php?mid=hotdeal&category=1196844726&listStyle=webzine&document_srl=${9500000 + i}">먹거리 특가 ${i}</a></h3></li>`
    );
  }
  const html = `<html><body>
    <ul class="tabs"><li><a href="/index.php?mid=hotdeal&category=1196844901&listStyle=webzine">카테고리 탭</a></li></ul>
    <table><tr><td class="title"><a href="/index.php?mid=hotdeal&category=1196844726&listStyle=webzine&document_srl=9400000">공지 안내글</a></td></tr></table>
    <a href="/index.php?mid=hotdeal&act=dispMemberLoginForm&category=1196844726&document_srl=9300000">로그인 링크</a>
    <a href="/index.php?mid=hotdeal&act=dispBoardWrite&category=1196844726&document_srl=9200000">글쓰기 액션</a>
    <a href="/index.php?mid=hotdeal&category=1&category=2&document_srl=9100000">카테고리 두 번 글</a>
    <a href="/1598251840">카테고리 없는 사이드 링크</a>
    <ul>${items.join('\n')}</ul></body></html>`;
  globalThis.fetch = async () => new Response(html, { status: 200 });

  try {
    const config = baseTestConfig([boardUrl]);
    const { posts } = await fetchLatestPosts(config);
    const ids = posts.map((post) => post.id).sort();
    assert.deepEqual(
      ids,
      ['fmkorea-post:9400000', 'fmkorea-post:9100000', 'fmkorea-post:1598251840', ...[0, 1, 2, 3, 4].map((i) => `fmkorea-post:${9500000 + i}`)].sort()
    );
    for (const post of posts) {
      assert.strictEqual(post.link, `https://www.fmkorea.com/${post.id.split(':')[1]}`);
    }
    assert.ok(!posts.some((post) => post.title.includes('카테고리 탭')));
    assert.ok(!posts.some((post) => post.title.includes('로그인')));
    assert.ok(!posts.some((post) => post.id === 'fmkorea-post:9200000'), 'act= 액션 링크는 글이 아니다');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('collectUrlCandidates: ddosCheckOnly 후보 토글', () => {
  const url = 'https://www.fmkorea.com/hotdeal';
  assert.equal(collectUrlCandidates(url, 1).length, 2);
  assert.deepEqual(collectUrlCandidates(url, 1, false), [url]);
  assert.deepEqual(collectUrlCandidates(url, 2, false), [`${url}?page=2`]);
});

test('deriveBoardMirrors derives the opposite host', () => {
  assert.deepEqual(deriveBoardMirrors('https://m.fmkorea.com/hotdeal'), [
    'https://www.fmkorea.com/hotdeal',
  ]);
});

test('computeRequestDelayMs adds bounded jitter', () => {
  assert.equal(computeRequestDelayMs(1500, 1000, () => 0), 1500);
  assert.equal(computeRequestDelayMs(1500, 1000, () => 0.999), 2499);
  assert.equal(computeRequestDelayMs(0, 0), 0);
});

test('fetchLatestPosts aborts on first block with AntiBotBlockedError when abortOnBlock', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('<html><body>에펨코리아 보안 시스템</body></html>', { status: 200 });
  };
  try {
    const config = baseTestConfig(
      ['https://m.fmkorea.com/index.php?mid=a', 'https://www.fmkorea.com/index.php?mid=b'],
      { abortOnBlock: true, maxPagesPerPoll: 3 }
    );
    const { captured, result } = await captureLog(() =>
      fetchLatestPosts(config).then(
        () => undefined,
        (error) => error
      )
    );
    assert.ok(result instanceof AntiBotBlockedError);
    assert.equal(calls, 1);
    const aborted = parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.aborted');
    assert.equal(aborted.length, 1);
    assert.equal(aborted[0].requestCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts treats an all-seen page as valid (no extra candidate/mirror requests)', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(makeBoardHtml(9300000, 2, '중복'), { status: 200 });
  };
  try {
    const config = baseTestConfig([
      'https://m.fmkorea.com/index.php?mid=x',
      'https://m.fmkorea.com/index.php?mid=y',
    ]);
    const { result: posts } = await captureLog(async () => (await fetchLatestPosts(config)).posts);
    assert.equal(posts.length, 2);
    assert.equal(urls.length, 2, 'board 당 1회 요청만');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts returns partial posts with blocked:true when a later board aborts', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('mid=okboard')) {
      return new Response(makeBoardHtml(9200000, 3, '정상보드'), { status: 200 });
    }
    return new Response('<html><body>에펨코리아 보안 시스템</body></html>', { status: 200 });
  };
  try {
    const config = baseTestConfig(
      ['https://www.fmkorea.com/index.php?mid=okboard', 'https://www.fmkorea.com/index.php?mid=secured'],
      { abortOnBlock: true, boardMirrorFallback: false }
    );
    const { captured, result } = await captureLog(() => fetchLatestPosts(config));
    assert.equal(result.blocked, true);
    assert.equal(result.posts.length, 3);
    const aborted = parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.aborted');
    assert.equal(aborted.length, 1);
    assert.equal(aborted[0].collectedBeforeAbort, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchLatestPosts reports blocked:false on a clean cycle', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(makeBoardHtml(9300000, 2, '정상'), { status: 200 });
  try {
    const config = baseTestConfig(['https://www.fmkorea.com/index.php?mid=okboard'], { abortOnBlock: true });
    const result = await fetchLatestPosts(config);
    assert.equal(result.blocked, false);
    assert.equal(result.posts.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const MARKER_HTML = '<html><head><title>잠시만요</title></head><body><script>x=1</script>에펨코리아 보안 시스템 잠깐 기다려 주세요</body></html>';
const OK_HTML = '<html><body>정상 페이지</body></html>';

const fakeClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
};

test('waitForChallengeToClear: 마커가 사라지면 passed 와 새 본문을 돌려준다', async () => {
  const clock = fakeClock();
  let calls = 0;
  const page = { content: async () => (++calls >= 3 ? OK_HTML : MARKER_HTML) };
  const result = await waitForChallengeToClear(page, MARKER_HTML, { maxWaitMs: 30000, ...clock });
  assert.equal(result.outcome, 'passed');
  assert.equal(result.body, OK_HTML);
  assert.equal(result.waitedMs, 6000);
  assert.equal(calls, 3);
});

test('waitForChallengeToClear: 네비게이션 중 content() 예외는 삼키고 계속 폴링한다', async () => {
  const clock = fakeClock();
  let calls = 0;
  const page = {
    content: async () => {
      calls += 1;
      if (calls <= 2) throw new Error('Execution context was destroyed, most likely because of a navigation');
      return OK_HTML;
    },
  };
  const result = await waitForChallengeToClear(page, MARKER_HTML, { maxWaitMs: 30000, ...clock });
  assert.equal(result.outcome, 'passed');
  assert.equal(calls, 3);
});

test('waitForChallengeToClear: 끝까지 마커가 남으면 timeout, 대기는 maxWaitMs 를 넘지 않는다', async () => {
  const clock = fakeClock();
  const page = { content: async () => MARKER_HTML };
  const result = await waitForChallengeToClear(page, MARKER_HTML, { maxWaitMs: 5000, ...clock });
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.waitedMs, 5000);
});

test('waitForChallengeToClear: maxWaitMs 0 이면 content() 를 다시 읽지 않고 즉시 timeout', async () => {
  const clock = fakeClock();
  let calls = 0;
  const page = { content: async () => { calls += 1; return OK_HTML; } };
  const result = await waitForChallengeToClear(page, MARKER_HTML, { maxWaitMs: 0, ...clock });
  assert.equal(result.outcome, 'timeout');
  assert.equal(calls, 0);
});

test('extractChallengeSnippet: title 과 태그/스크립트를 걷어낸 본문 400자', () => {
  const { title, snippet } = extractChallengeSnippet(MARKER_HTML);
  assert.equal(title, '잠시만요');
  assert.equal(snippet, '에펨코리아 보안 시스템 잠깐 기다려 주세요');
  const long = extractChallengeSnippet(`<html><body>${'가'.repeat(1000)}</body></html>`);
  assert.equal(long.snippet.length, 400);
});

test('waitForChallengeToClear: content() 가 영원히 pending 이어도 마감 시각에 timeout 을 반환한다', async () => {
  const page = { content: () => new Promise(() => {}) };
  const started = Date.now();
  const result = await waitForChallengeToClear(page, MARKER_HTML, { maxWaitMs: 120, intervalMs: 20 });
  const elapsed = Date.now() - started;
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.body, MARKER_HTML);
  assert.ok(elapsed >= 100 && elapsed < 1000, `elapsed=${elapsed}`);
});

test('raceWithDeadline: 마감 초과 시 DeadlineExceededError, 진 promise 의 늦은 reject 는 unhandled 가 아니다', async () => {
  let rejectLate;
  const late = new Promise((_, reject) => { rejectLate = reject; });
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(raceWithDeadline(late, 30, 'x'), DeadlineExceededError);
    rejectLate(new Error('late'));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('raceWithDeadline: 제때 끝나면 값을 돌려주고 타이머를 남기지 않는다', async () => {
  assert.equal(await raceWithDeadline(Promise.resolve(7), 60_000, 'x'), 7);
  await assert.rejects(raceWithDeadline(Promise.reject(new Error('e')), 60_000, 'x'), /e/);
});

const deadlineConfig = (overrides = {}) =>
  baseTestConfig(
    ['https://www.fmkorea.com/index.php?mid=a', 'https://m.fmkorea.com/index.php?mid=b'],
    {
      crawlMode: 'playwright',
      abortOnBlock: true,
      playwrightNavigationTimeoutMs: 20,
      playwrightWaitAfterLoadMs: 0,
      playwrightChallengeWaitMs: 0,
      maxPagesPerPoll: 3,
      ...overrides,
    }
  );

test('마커 없이 브라우저 마감 초과: blocked 가 아닌 일반 실패, 첫 시도 뒤 후보·미러·보드 요청 중단', async () => {
  let innerCalls = 0;
  let httpCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { httpCalls += 1; return new Response('', { status: 200 }); };
  __testing.setPlaywrightInner(() => { innerCalls += 1; return new Promise(() => {}); });
  __testing.setAttemptSlackMs(30);
  try {
    const { captured, result: error } = await captureLog(() =>
      fetchLatestPosts(deadlineConfig()).then(() => undefined, (e) => e)
    );
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof AntiBotBlockedError));
    assert.match(error.message, /deadline/i);
    assert.equal(innerCalls, 1, '마감 초과 뒤 추가 후보/페이지/미러/보드 시도가 없어야 한다');
    assert.equal(httpCalls, 0);
    const dl = parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.deadline');
    assert.equal(dl.length, 1);
    assert.equal(dl[0].sawMarker, false);
  } finally {
    __testing.setPlaywrightInner(undefined);
    __testing.setAttemptSlackMs(20_000);
    globalThis.fetch = originalFetch;
  }
});

test('마커를 본 뒤 마감 초과: 차단 증거가 있으므로 AntiBotBlockedError', async () => {
  let innerCalls = 0;
  __testing.setPlaywrightInner((_u, _ua, _c, progress) => {
    innerCalls += 1;
    progress.sawMarker = true;
    return new Promise(() => {});
  });
  __testing.setAttemptSlackMs(30);
  try {
    const { captured, result: error } = await captureLog(() =>
      fetchLatestPosts(deadlineConfig()).then(() => undefined, (e) => e)
    );
    assert.ok(error instanceof AntiBotBlockedError);
    assert.equal(innerCalls, 1);
    const dl = parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.deadline');
    assert.equal(dl[0].sawMarker, true);
  } finally {
    __testing.setPlaywrightInner(undefined);
    __testing.setAttemptSlackMs(20_000);
  }
});

test('마감 초과 사이클은 폴 루프에서 비차단 실패로 집계되고 5회 누적 시 readiness 를 내린다', async () => {
  const { runPollAttempt } = await import('../dist/entrypoints/pollLoop.js');
  __testing.setPlaywrightInner(() => new Promise(() => {}));
  __testing.setAttemptSlackMs(10);
  const outcomes = [];
  const readiness = [];
  let state = { consecutiveFailures: 0 };
  try {
    await captureLog(async () => {
      for (let i = 0; i < 5; i += 1) {
        state = await runPollAttempt(
          async () => { await fetchLatestPosts(deadlineConfig()); },
          state,
          (r) => readiness.push(r),
          (o) => outcomes.push(o)
        );
      }
    });
  } finally {
    __testing.setPlaywrightInner(undefined);
    __testing.setAttemptSlackMs(20_000);
  }
  assert.deepEqual(outcomes, ['failed', 'failed', 'failed', 'failed', 'failed']);
  assert.equal(state.consecutiveNonBlockedFailures, 5);
  assert.equal(state.consecutiveBlocked, 0);
  assert.deepEqual(readiness, [false]);
});

const POSTS_HTML = (id, label) =>
  `<html><body><a href="https://www.fmkorea.com/${id}">${label} 특가</a></body></html>`;

const fakeBrowser = (pageFactory, { cookies = async () => [], close = async () => {} } = {}) => ({
  version: () => '156.0.8078.114',
  isConnected: () => true,
  close: async () => {},
  newContext: async () => {
    const pages = new Set();
    return {
      on: () => {},
      addCookies: async () => {},
      route: async () => {},
      pages: () => [...pages],
      newPage: async () => {
        const page = {
          on: () => {},
          mainFrame: () => ({}),
          close: async () => { await close(); pages.delete(page); },
          ...pageFactory(),
        };
        pages.add(page);
        return page;
      },
      cookies,
      close,
    };
  },
});

const pwConfig = (overrides = {}) =>
  deadlineConfig({
    boardUrls: ['https://www.fmkorea.com/index.php?mid=a'],
    boardUrl: 'https://www.fmkorea.com/index.php?mid=a',
    boardMirrorFallback: false,
    ddosCheckCandidate: false,
    ...overrides,
  });

test('챌린지 통과 뒤 탭 정리가 멈춰 마감돼도 차단이 아닌 정상 본문을 반환한다', async () => {
  let n = 0;
  const config = pwConfig({
    playwrightNavigationTimeoutMs: 500,
    playwrightChallengeWaitMs: 3000,
    abortOnBlock: true,
    maxPagesPerPoll: 1,
  });
  __testing.installBrowser(
    fakeBrowser(
      () => ({
        goto: async () => ({ status: () => 200 }),
        waitForTimeout: async () => {},
        content: async () => (++n === 1 ? MARKER_HTML : POSTS_HTML(7000001, '통과')),
      }),
      { cookies: () => new Promise(() => {}), close: () => new Promise(() => {}) }
    ),
    config
  );
  __testing.setAttemptSlackMs(400);
  try {
    const { posts, blocked } = await captureLog(() => fetchLatestPosts(config)).then((r) => r.result);
    assert.equal(blocked, false);
    assert.equal(posts.length, 1);
  } finally {
    __testing.setAttemptSlackMs(20_000);
    __testing.resetBrowser();
  }
});

test('goto 가 429 를 받은 뒤 content() 가 멈추면 차단 증거로 분류한다', async () => {
  const config = pwConfig({ playwrightNavigationTimeoutMs: 30 });
  __testing.installBrowser(
    fakeBrowser(() => ({
      goto: async () => ({ status: () => 429 }),
      waitForTimeout: async () => {},
      content: () => new Promise(() => {}),
    })),
    config
  );
  try {
    const { captured, result: error } = await captureLog(() =>
      fetchLatestPosts(config).then(() => undefined, (e) => e)
    );
    assert.ok(error instanceof AntiBotBlockedError);
    const dl = parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.deadline');
    assert.equal(dl[0].sawMarker, true);
  } finally {
    __testing.resetBrowser();
  }
});

test('goto 가 200 이면 content() 마감은 여전히 비차단 기술 실패', async () => {
  const config = pwConfig({ playwrightNavigationTimeoutMs: 30 });
  __testing.installBrowser(
    fakeBrowser(() => ({
      goto: async () => ({ status: () => 200 }),
      waitForTimeout: async () => {},
      content: () => new Promise(() => {}),
    })),
    config
  );
  try {
    const { result: error } = await captureLog(() =>
      fetchLatestPosts(config).then(() => undefined, (e) => e)
    );
    assert.ok(error instanceof Error && !(error instanceof AntiBotBlockedError));
  } finally {
    __testing.resetBrowser();
  }
});

test('첫 보드 수집 뒤 둘째 보드 기술적 마감: 글은 반환하고 technicalAbort:true, 이후 보드 요청 없음', async () => {
  let calls = 0;
  __testing.setPlaywrightInner(async (url) => {
    calls += 1;
    if (url.includes('mid=a')) return { body: POSTS_HTML(7100001, '첫보드'), note: 'ok', blocked: false };
    return { note: 'deadline', blocked: false, deadlineExceeded: true };
  });
  try {
    const config = deadlineConfig({
      boardUrls: [
        'https://www.fmkorea.com/index.php?mid=a',
        'https://www.fmkorea.com/index.php?mid=b',
        'https://www.fmkorea.com/index.php?mid=c',
      ],
      boardMirrorFallback: false,
      ddosCheckCandidate: false,
      maxPagesPerPoll: 1,
    });
    const { captured, result } = await captureLog(() => fetchLatestPosts(config));
    assert.equal(result.posts.length, 1);
    assert.equal(result.blocked, false);
    assert.equal(result.technicalAbort, true);
    assert.equal(calls, 2, '셋째 보드는 요청하지 않는다');
    assert.ok(parsedLogs(captured).some((e) => e.event === 'monitor.fetch.technicalAbort'));
  } finally {
    __testing.setPlaywrightInner(undefined);
  }
});

const statusPage = (status, content) => () => ({
  goto: async () => ({ status: () => status }),
  waitForTimeout: async () => {},
  content,
});

const runBlockedCase = async (status, content, extra = {}) => {
  const config = pwConfig({ playwrightNavigationTimeoutMs: 200, ...extra });
  __testing.installBrowser(fakeBrowser(statusPage(status, content)), config);
  try {
    return await captureLog(() => fetchLatestPosts(config).then((r) => r, (e) => e)).then((r) => r.result);
  } finally {
    __testing.resetBrowser();
  }
};

test('429 + 빈 본문 / 마커 없는 오류 본문 / content() 예외 / 비게시판 본문은 모두 차단으로 분류된다', async () => {
  const cases = [
    async () => '',
    async () => 'Too Many Requests',
    async () => '{"error":-1,"message":"보안 시스템에 의해 접속이 일시 차단되었습니다. 잠시 후 다시 시도해주세요."}',
    async () => { throw new Error('Execution context was destroyed'); },
  ];
  for (const content of cases) {
    const result = await runBlockedCase(429, content);
    assert.ok(result instanceof AntiBotBlockedError, String(result));
  }
  for (const status of [403, 430]) {
    assert.ok((await runBlockedCase(status, async () => '')) instanceof AntiBotBlockedError);
  }
});

test('200 정상 응답은 차단 아님', async () => {
  const result = await runBlockedCase(200, async () => POSTS_HTML(7200001, '정상'));
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
});

test('429 로 시작했어도 챌린지가 통과돼 게시판 본문을 확보하면 차단 증거가 해제된다', async () => {
  let n = 0;
  const result = await runBlockedCase(
    429,
    async () => (++n === 1 ? MARKER_HTML : POSTS_HTML(7300001, '통과')),
    { playwrightChallengeWaitMs: 3000 }
  );
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
});

test('429 상태에서 마커만 사라지고 게시판 본문이 아니면 해제하지 않는다', async () => {
  let n = 0;
  const result = await runBlockedCase(
    429,
    async () => (++n === 1 ? MARKER_HTML : '<html><body>빈 페이지</body></html>'),
    { playwrightChallengeWaitMs: 3000 }
  );
  assert.ok(result instanceof AntiBotBlockedError);
});

test('보드 2개: A 정상, B 429(마커 없음) 이면 partial(blocked:true, A 의 글) 이고 B 의 추가 후보 요청이 없다', async () => {
  const gotos = [];
  const config = deadlineConfig({
    boardUrls: ['https://www.fmkorea.com/index.php?mid=a', 'https://www.fmkorea.com/index.php?mid=b'],
    boardMirrorFallback: false,
    ddosCheckCandidate: true,
    maxPagesPerPoll: 3,
    playwrightNavigationTimeoutMs: 200,
  });
  __testing.installBrowser(
    fakeBrowser(() => {
      let current = '';
      return {
        goto: async (url) => {
          gotos.push(url);
          current = url;
          return { status: () => (url.includes('mid=b') ? 429 : 200) };
        },
        waitForTimeout: async () => {},
        content: async () => (current.includes('mid=b') ? '' : POSTS_HTML(7400001, 'A보드')),
      };
    }),
    config
  );
  try {
    const { result } = await captureLog(() => fetchLatestPosts(config));
    assert.equal(result.blocked, true);
    assert.equal(result.posts.length, 1);
    assert.equal(gotos.filter((u) => u.includes('mid=b')).length, 1);
  } finally {
    __testing.resetBrowser();
  }
});

test('옛 브라우저의 늦은 탭 정리 실패가 새 브라우저의 세션을 건드리지 않는다', async () => {
  let rejectClose;
  const closedB = [];
  const config = pwConfig({ playwrightNavigationTimeoutMs: 200, playwrightPersistCookies: true, maxPagesPerPoll: 1 });
  const browserA = fakeBrowser(
    statusPage(200, async () => POSTS_HTML(7500001, 'A')),
    {
      close: () => new Promise((_, reject) => { rejectClose = reject; }),
    }
  );
  __testing.installBrowser(browserA, config);
  __testing.setAttemptSlackMs(50);
  try {
    // 시도 1: 정상 본문을 읽은 뒤 탭 정리가 멈춰 전체 마감 -> 정상 본문 반환, A 폐기
    const first = await captureLog(() => fetchLatestPosts(config)).then((r) => r.result);
    assert.equal(first.posts.length, 1);

    // 새 브라우저 B 가 현재 공유 브라우저가 된다
    const { browser: browserB, rec } = recordingBrowser({ status: 200, content: async () => POSTS_HTML(7500002, 'B') });
    browserB.close = async () => { closedB.push(true); };
    __testing.installBrowser(browserB, config);
    const second = await captureLog(() => fetchLatestPosts(config)).then((r) => r.result);
    assert.equal(second.posts.length, 1);

    // 옛 A 의 늦은 실패
    rejectClose(new Error('late close failure'));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(closedB.length, 0, 'B 가 폐기되면 안 된다');
    const third = await captureLog(() => fetchLatestPosts(config)).then((r) => r.result);
    assert.equal(third.posts.length, 1);
    assert.equal(rec.contextOptions.length, 1, 'B 의 세션이 유지되어야 한다');
  } finally {
    __testing.setAttemptSlackMs(20_000);
    __testing.resetBrowser();
  }
});

// --- 상태코드 중간 페이지(430) 대기 ---
const withFakeChallengeClock = async (fn) => {
  let t = 0;
  __testing.setChallengeClock({ now: () => t, sleep: async (ms) => { t += ms; } });
  try {
    return await fn();
  } finally {
    __testing.setChallengeClock({});
  }
};

const challengeCounts = async () => {
  const { metrics } = await import('../dist/metrics.js');
  return {
    passed: metrics.get('hotdeal_challenge_total', { outcome: 'passed' }),
    timeout: metrics.get('hotdeal_challenge_total', { outcome: 'timeout' }),
  };
};

const runStatusCase = async (status, contents, { waitMs = 30000, abortOnBlock = true } = {}) => {
  const { metrics } = await import('../dist/metrics.js');
  metrics.reset();
  let n = 0;
  let reads = 0;
  const config = pwConfig({ abortOnBlock, playwrightNavigationTimeoutMs: 500, playwrightChallengeWaitMs: waitMs, maxPagesPerPoll: 1 });
  __testing.installBrowser(
    fakeBrowser(
      statusPage(status, async () => {
        reads += 1;
        const c = contents[Math.min(n++, contents.length - 1)];
        if (c instanceof Error) throw c;
        return c;
      })
    ),
    config
  );
  try {
    const { captured, result } = await withFakeChallengeClock(() =>
      captureLog(() => fetchLatestPosts(config).then((r) => r, (e) => e))
    );
    return { result, reads, counts: await challengeCounts(), logs: parsedLogs(captured) };
  } finally {
    __testing.resetBrowser();
  }
};

const BOARD = POSTS_HTML(7600001, '게시판');
const BLANK = '<html><body>잠시 기다리면 접속됩니다</body></html>';

test('430 + 첫 본문 마커 없음(게시판 아님) + 이후 게시판: 대기 끝에 passed', async () => {
  const { result, counts, logs } = await runStatusCase(430, [BLANK, BLANK, BOARD]);
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(counts, { passed: 1, timeout: 0 });
  const ch = logs.filter((e) => e.event === 'monitor.fetch.challenge');
  assert.equal(ch.length, 1);
  assert.equal(ch[0].marker, 'http_status_430');
  assert.equal(ch[0].outcome, 'passed');
});

test('430 + 끝까지 게시판 아님: timeout 으로 blocked', async () => {
  const { result, counts, reads } = await runStatusCase(430, [BLANK], { waitMs: 6000 });
  assert.ok(result instanceof AntiBotBlockedError);
  assert.deepEqual(counts, { passed: 0, timeout: 1 });
  assert.ok(reads >= 3);
});

test('430 + 첫 본문 마커 있음 -> 게시판: passed (기존 경로)', async () => {
  const { result, counts, logs } = await runStatusCase(430, [MARKER_HTML, BOARD]);
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(counts, { passed: 1, timeout: 0 });
  assert.equal(logs.find((e) => e.event === 'monitor.fetch.challenge').marker, '에펨코리아 보안 시스템');
});

test('430 + 마커가 사라져도 게시판이 아니면 passed 아님', async () => {
  const { result, counts } = await runStatusCase(430, [MARKER_HTML, BLANK], { waitMs: 6000 });
  assert.ok(result instanceof AntiBotBlockedError);
  assert.deepEqual(counts, { passed: 0, timeout: 1 });
});

test('200 + 마커 없음: 대기 없이 정상', async () => {
  const { result, counts, reads } = await runStatusCase(200, [BOARD]);
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(counts, { passed: 0, timeout: 0 });
  assert.equal(reads, 1);
});

test('430 + 전환 중 content() 예외 몇 번 뒤 게시판: passed', async () => {
  const nav = new Error('Execution context was destroyed, most likely because of a navigation');
  const { result, counts } = await runStatusCase(430, [BLANK, nav, nav, BOARD]);
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(counts, { passed: 1, timeout: 0 });
});

test('430 + 첫 content() 예외 + 이후 게시판: 대기에 들어가 passed', async () => {
  const nav = new Error('Execution context was destroyed, most likely because of a navigation');
  const { result, counts } = await runStatusCase(430, [nav, BLANK, BOARD]);
  assert.equal(result.blocked, false);
  assert.equal(result.posts.length, 1);
  assert.deepEqual(counts, { passed: 1, timeout: 0 });
});

test('430 + 첫 content() 예외 + 끝까지 게시판 아님: timeout, blocked, 사유 challenge_wait_timeout', async () => {
  const nav = new Error('Execution context was destroyed');
  const { result, counts, logs } = await runStatusCase(430, [nav, BLANK], { waitMs: 6000 });
  assert.ok(result instanceof AntiBotBlockedError);
  assert.deepEqual(counts, { passed: 0, timeout: 1 });
  assert.equal(logs.find((e) => e.event === 'monitor.fetch.blocked').reason, 'challenge_wait_timeout');
});

test('대기 기능 꺼짐(0) + 430 이면 wait_not_entered 사유로 blocked', async () => {
  const { result, logs } = await runStatusCase(430, [BLANK], { waitMs: 0 });
  assert.ok(result instanceof AntiBotBlockedError);
  assert.equal(logs.find((e) => e.event === 'monitor.fetch.blocked').reason, 'wait_not_entered');
});

test('200 + 첫 content() 예외: 기존대로 대기 없이 일반 실패(차단 아님)', async () => {
  const { result, counts } = await runStatusCase(200, [new Error('boom')]);
  assert.ok(result instanceof Error && !(result instanceof AntiBotBlockedError));
  assert.deepEqual(counts, { passed: 0, timeout: 0 });
});

const captureAllLogs = async (run) => {
  const captured = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => captured.push(args.join(' '));
  console.warn = (...args) => captured.push(args.join(' '));
  console.error = (...args) => captured.push(args.join(' '));
  try {
    const result = await run();
    return { captured: captured.map((line) => JSON.parse(line)), result };
  } finally {
    Object.assign(console, originals);
  }
};

test('board that parses 0 posts is counted as failed while others succeed', async () => {
  const { metrics } = await import('../dist/metrics.js');
  metrics.reset();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes('mid=okboard')
      ? new Response(makeBoardHtml(9400000, 2, '정상'), { status: 200 })
      : new Response('<html><body>empty</body></html>', { status: 200 });
  try {
    const okUrl = 'https://www.fmkorea.com/index.php?mid=okboard';
    const emptyUrl = 'https://www.fmkorea.com/index.php?mid=emptyboard';
    const { captured, result } = await captureAllLogs(() => fetchLatestPosts(baseTestConfig([okUrl, emptyUrl])));
    assert.equal(result.posts.length, 2);
    assert.equal(metrics.get('hotdeal_board_fetch_failed_total'), 1);
    const failed = captured.filter((e) => e.event === 'monitor.fetch.board.failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].level, 'error');
    assert.equal(failed[0].url, emptyUrl);
    assert.ok(Array.isArray(failed[0].attempts) && failed[0].attempts.length <= 6);
    const boardLogs = captured.filter((e) => e.event === 'monitor.fetch.board');
    assert.equal(boardLogs.find((e) => e.url === okUrl).parsedCount, 2);
    assert.equal(boardLogs.find((e) => e.url === emptyUrl).parsedCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('all boards failing throws but still records one failure per board', async () => {
  const { metrics } = await import('../dist/metrics.js');
  metrics.reset();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html><body>empty</body></html>', { status: 200 });
  try {
    const config = baseTestConfig([
      'https://www.fmkorea.com/index.php?mid=a',
      'https://www.fmkorea.com/index.php?mid=b',
    ]);
    const { captured, result } = await captureAllLogs(() =>
      fetchLatestPosts(config).then(() => undefined, (error) => error)
    );
    assert.match(String(result), /No valid board content found/);
    assert.equal(metrics.get('hotdeal_board_fetch_failed_total'), 2);
    assert.equal(captured.filter((e) => e.event === 'monitor.fetch.board.failed').length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('board whose posts all overlap earlier boards is not a failure', async () => {
  const { metrics } = await import('../dist/metrics.js');
  metrics.reset();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(makeBoardHtml(9500000, 2, '중복'), { status: 200 });
  try {
    const config = baseTestConfig([
      'https://www.fmkorea.com/index.php?mid=x',
      'https://www.fmkorea.com/index.php?mid=y',
    ]);
    const { captured, result } = await captureAllLogs(() => fetchLatestPosts(config));
    assert.equal(result.posts.length, 2);
    assert.equal(metrics.get('hotdeal_board_fetch_failed_total'), 0);
    assert.equal(captured.filter((e) => e.event === 'monitor.fetch.board.failed').length, 0);
    const second = captured.filter((e) => e.event === 'monitor.fetch.board')[1];
    assert.equal(second.postCount, 0);
    assert.ok(second.parsedCount > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('blocked boards (aborted or not) do not increment the board failure counter', async () => {
  const { metrics } = await import('../dist/metrics.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes('mid=okboard')
      ? new Response(makeBoardHtml(9600000, 1, '정상'), { status: 200 })
      : new Response('<html><body>에펨코리아 보안 시스템</body></html>', { status: 200 });
  try {
    const boards = ['https://www.fmkorea.com/index.php?mid=okboard', 'https://www.fmkorea.com/index.php?mid=secured'];
    for (const abortOnBlock of [true, false]) {
      metrics.reset();
      const { captured } = await captureAllLogs(() =>
        fetchLatestPosts(baseTestConfig(boards, { abortOnBlock, boardMirrorFallback: false }))
      );
      assert.equal(metrics.get('hotdeal_board_fetch_failed_total'), 0, `abortOnBlock=${abortOnBlock}`);
      assert.equal(captured.filter((e) => e.event === 'monitor.fetch.board.failed').length, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- 리소스 차단 해제 / 진단 로그 ---
// 컨텍스트 옵션·route 핸들러·page 이벤트 핸들러를 붙잡는 가짜 브라우저.
const recordingBrowser = ({ status, content, cookies = async () => [], version = '156.0.8078.114', evaluate }) => {
  const rec = { contextOptions: [], contextHandlers: [], addedCookies: [], closedPages: 0, closedContexts: 0, routeHandler: undefined, pageHandlers: {}, emitNav: undefined };
  const mainFrame = {};
  const browser = {
    version: () => version,
    isConnected: () => true,
    close: async () => {},
    newContext: async (options) => {
      rec.contextOptions.push(options);
      const handlers = {};
      const pages = new Set();
      rec.contextHandlers.push(handlers);
      return {
        on: (name, handler) => { handlers[name] = handler; },
        addCookies: async (value) => { rec.addedCookies.push(value); },
        route: async (_pattern, handler) => { rec.routeHandler = handler; },
        cookies,
        pages: () => [...pages],
        close: async () => { rec.closedContexts++; handlers.close?.(); },
        newPage: async () => {
          const page = {
            route: async (_pattern, handler) => { rec.routeHandler = handler; },
            close: async () => { rec.closedPages++; pages.delete(page); },
            ...(evaluate ? { evaluate } : {}),
            on: (name, handler) => { rec.pageHandlers[name] = handler; },
            mainFrame: () => mainFrame,
            url: () => 'https://www.fmkorea.com/final',
            goto: async () => {
              rec.emitNav = (navStatus) =>
                rec.pageHandlers.response?.({
                  status: () => navStatus,
                  request: () => ({
                    isNavigationRequest: () => true,
                    frame: () => mainFrame,
                    method: () => 'GET',
                    resourceType: () => 'document',
                    url: () => 'https://www.fmkorea.com/index.php?mid=a',
                  }),
                });
              // 문서 응답이 오면 response 이벤트가 먼저 발생한다.
              rec.pageHandlers.response?.({
                status: () => status,
                request: () => ({
                  isNavigationRequest: () => true,
                  frame: () => mainFrame,
                  method: () => 'GET',
                  resourceType: () => 'document',
                  url: () => 'https://www.fmkorea.com/index.php?mid=a&secret=1',
                }),
              });
              return { status: () => status };
            },
            waitForTimeout: async () => {},
            content,
          };
          pages.add(page);
          return page;
        },
      };
    },
  };
  return { browser, rec };
};

const routeCall = (rec, type) => {
  const calls = [];
  rec.routeHandler({
    request: () => ({
      resourceType: () => type,
      method: () => 'GET',
      url: () => `https://img.fmkorea.com/a.png?x=1`,
    }),
    abort: async () => { calls.push('abort'); },
    continue: async () => { calls.push('continue'); },
  });
  return calls;
};

const runRecording = async (opts, configOverrides = {}) => {
  const { browser, rec } = recordingBrowser(opts);
  const config = pwConfig({
    playwrightNavigationTimeoutMs: 500,
    playwrightChallengeWaitMs: 6000,
    maxPagesPerPoll: 1,
    playwrightBlockResources: true,
    ...configOverrides,
  });
  __testing.installBrowser(browser, config);
  try {
    const out = await withFakeChallengeClock(() =>
      captureLog(() => fetchLatestPosts(config).then((r) => r, (e) => e))
    );
    return { rec, result: out.result, logs: parsedLogs(out.captured) };
  } finally {
    __testing.resetBrowser();
  }
};

test('모바일 기본 설정: 페이지·폴링이 바뀌어도 Android 설정과 브라우저 세션을 유지한다', async () => {
  const cookies = [{ name: 'visitor', value: 'anonymous', domain: '.fmkorea.com', path: '/' }];
  let nextId = 8200000;
  const { browser, rec } = recordingBrowser({
    status: 200,
    content: async () => POSTS_HTML(nextId++, '모바일'),
    cookies: async () => cookies,
  });
  const config = pwConfig({ playwrightNavigationTimeoutMs: 500, maxPagesPerPoll: 2 });
  __testing.installBrowser(browser, config);
  try {
    for (let poll = 0; poll < 2; poll++) {
      const { result } = await captureLog(() => fetchLatestPosts(config));
      assert.equal(result.posts.length, 2);
      assert.equal(result.blocked, false);
    }
    assert.equal(rec.contextOptions.length, 1);
    assert.equal(rec.closedPages, 4);
    assert.equal(rec.closedContexts, 0);
    for (const options of rec.contextOptions) {
      assert.match(options.userAgent, /Android.*Pixel 7.*Chrome\/.*Mobile/);
      assert.equal(options.userAgent, rec.contextOptions[0].userAgent);
      assert.equal(options.isMobile, true);
      assert.equal(options.hasTouch, true);
      assert.ok(options.viewport.width < 500);
      assert.ok(options.deviceScaleFactor > 1);
    }
    assert.deepEqual(rec.addedCookies, [], '쿠키 스냅샷을 복원하지 않고 브라우저가 관리한다');

    // UA가 우연히 같아도 데스크톱 설정에 모바일 쿠키를 넣지 않는다.
    await captureLog(() => fetchLatestPosts({
      ...config,
      playwrightMobile: false,
      userAgent: rec.contextOptions[0].userAgent,
      maxPagesPerPoll: 1,
    }));
    assert.equal(rec.contextOptions.length, 2, '기기가 다르면 세션을 분리한다');
    assert.equal(rec.addedCookies.length, 0);
  } finally {
    __testing.resetBrowser();
  }
});

test('데스크톱 설정에서는 여러 페이지에 USER_AGENT를 고정하고 데스크톱 화면을 사용한다', async () => {
  const { rec, result } = await runRecording(
    { status: 200, content: async () => POSTS_HTML(8200010, '데스크톱') },
    { playwrightMobile: false, userAgent: 'custom-desktop-agent', maxPagesPerPoll: 2 }
  );
  assert.equal(result.blocked, false);
  assert.equal(rec.contextOptions.length, 1);
  assert.equal(rec.closedPages, 2);
  for (const options of rec.contextOptions) {
    assert.equal(options.userAgent, 'custom-desktop-agent');
    assert.deepEqual(options.viewport, { width: 1366, height: 768 });
    assert.notEqual(options.isMobile, true);
    assert.notEqual(options.hasTouch, true);
  }
});

test('모바일 모드에서도 세션 재사용을 끌 수 있다', async () => {
  const { rec, result } = await runRecording(
    {
      status: 200,
      content: async () => POSTS_HTML(8200020, '모바일'),
      cookies: async () => [{ name: 'visitor', value: '1', domain: '.fmkorea.com', path: '/' }],
    },
    { playwrightMobile: true, playwrightPersistCookies: false, maxPagesPerPoll: 2 }
  );
  assert.equal(result.blocked, false);
  assert.equal(rec.contextOptions.length, 2);
  assert.equal(rec.closedContexts, 2);
  assert.deepEqual(rec.addedCookies, []);
});

test('HTTP 모드에서도 페이지마다 User-Agent를 바꾸지 않는다', async () => {
  const originalFetch = globalThis.fetch;
  const userAgents = [];
  globalThis.fetch = async (_url, options) => {
    userAgents.push(options.headers['User-Agent']);
    return new Response(POSTS_HTML(8200030, 'HTTP'), { status: 200 });
  };
  try {
    await captureLog(() => fetchLatestPosts(baseTestConfig(
      ['https://www.fmkorea.com/hotdeal'],
      { maxPagesPerPoll: 2, userAgent: 'fixed-http-agent' }
    )));
    assert.deepEqual(userAgents, ['fixed-http-agent', 'fixed-http-agent']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('모바일 UA의 Chrome 버전은 실제 실행 브라우저 버전과 일치한다', async () => {
  const { rec, result } = await runRecording({
    status: 200,
    version: '156.0.8078.114',
    content: async () => POSTS_HTML(8300001, '버전'),
  });
  assert.equal(result.blocked, false);
  assert.match(rec.contextOptions[0].userAgent, /Chrome\/156\.0\.8078\.114 Mobile/);
});

test('기본 브라우징은 리소스 라우팅 없이 HTTP 캐시와 이미지 로딩을 유지한다', async () => {
  const { rec, result } = await runRecording(
    { status: 200, content: async () => POSTS_HTML(8300002, '리소스') },
    { playwrightBlockResources: false }
  );
  assert.equal(result.blocked, false);
  assert.equal(rec.routeHandler, undefined);
});

test('차단 응답에서 갱신된 세션을 다음 폴링에서도 사용하고 페이지는 매번 닫는다', async () => {
  let read = 0;
  const { browser, rec } = recordingBrowser({
    status: 200,
    content: async () => (++read === 1 ? MARKER_HTML : POSTS_HTML(8300003, '복구')),
  });
  const config = pwConfig({ playwrightChallengeWaitMs: 0, maxPagesPerPoll: 1 });
  __testing.installBrowser(browser, config);
  try {
    await captureLog(() => assert.rejects(fetchLatestPosts(config), AntiBotBlockedError));
    const { result } = await captureLog(() => fetchLatestPosts(config));
    assert.equal(result.posts.length, 1);
    assert.equal(rec.contextOptions.length, 1, '차단 전후에 같은 컨텍스트를 사용해야 한다');
    assert.equal(rec.closedContexts, 0, '정상/차단 응답 때문에 세션을 지우면 안 된다');
    assert.equal(rec.closedPages, 2, '완료한 탭은 남기지 않는다');
  } finally {
    __testing.resetBrowser();
  }
});

test('auto 모드도 차단 즉시 중단 설정이면 HTTP fallback을 보내지 않는다', async () => {
  const originalFetch = globalThis.fetch;
  let httpCalls = 0;
  globalThis.fetch = async () => { httpCalls++; return new Response(POSTS_HTML(8300004, 'HTTP')); };
  __testing.setPlaywrightInner(async () => ({ blocked: true, note: 'blocked' }));
  try {
    await captureLog(() => assert.rejects(fetchLatestPosts(pwConfig({ crawlMode: 'auto' })), AntiBotBlockedError));
    assert.equal(httpCalls, 0);
  } finally {
    __testing.setPlaywrightInner(undefined);
    globalThis.fetch = originalFetch;
  }
});

test('원격 컨텍스트가 닫히면 새 세션으로 복구하고 옛 close 이벤트는 새 세션을 지우지 않는다', async () => {
  const { browser, rec } = recordingBrowser({ status: 200, content: async () => POSTS_HTML(8300005, '복구') });
  const config = pwConfig({ maxPagesPerPoll: 1 });
  __testing.installBrowser(browser, config);
  try {
    await captureLog(() => fetchLatestPosts(config));
    rec.contextHandlers[0].close();
    await captureLog(() => fetchLatestPosts(config));
    assert.equal(rec.contextOptions.length, 2);
    rec.contextHandlers[0].close();
    await captureLog(() => fetchLatestPosts(config));
    assert.equal(rec.contextOptions.length, 2, '옛 컨텍스트 이벤트가 새 세션을 지우면 안 된다');
  } finally {
    __testing.resetBrowser();
  }
});

test('route 핸들러: 메인 문서가 200 이면 image 를 abort', async () => {
  const { rec } = await runRecording({ status: 200, content: async () => POSTS_HTML(8100003, '정상') });
  assert.deepEqual(routeCall(rec, 'image'), ['abort']);
  assert.deepEqual(routeCall(rec, 'document'), ['continue']);
});

test('route 핸들러: 메인 문서가 429/430 이면 image 도 continue', async () => {
  for (const status of [429, 430]) {
    const { rec, logs } = await runRecording({ status, content: async () => MARKER_HTML });
    assert.deepEqual(routeCall(rec, 'image'), ['continue'], `status=${status}`);
    assert.equal(logs.find((e) => e.event === 'monitor.fetch.challenge').resourcesUnblocked, true);
  }
});

test('상태코드는 200 이어도 본문 마커가 보이면 이후 image 요청을 통과시킨다', async () => {
  const { rec, logs } = await runRecording({ status: 200, content: async () => MARKER_HTML });
  assert.deepEqual(routeCall(rec, 'image'), ['continue']);
  assert.equal(logs.find((e) => e.event === 'monitor.fetch.challenge').resourcesUnblocked, true);
});

test('정상 200 시도에는 challenge 로그가 없고 abort 상태가 유지된다', async () => {
  const { logs } = await runRecording({ status: 200, content: async () => POSTS_HTML(8100004, '정상') });
  assert.equal(logs.filter((e) => e.event === 'monitor.fetch.challenge').length, 0);
});

test('대기 timeout: diagnostics 로그가 1회, 쿠키 값 없이 남는다', async () => {
  const { logs, rec } = await runRecording({
    version: '156.0.1.2',
    status: 429,
    content: async () => MARKER_HTML,
    cookies: async () => [{ name: 'ak_bmsc', value: 'SECRET-VALUE', domain: '.fmkorea.com', path: '/' }],
  });
  const diag = logs.filter((e) => e.event === 'monitor.fetch.challenge.diagnostics');
  assert.equal(diag.length, 1);
  const d = diag[0];
  assert.equal(d.mainStatus, 429);
  assert.equal(d.finalUrl, 'https://www.fmkorea.com/final');
  assert.equal(d.snippet, undefined);
  assert.equal(d.abortedBeforeUnblock, 0);
  assert.equal(d.html, undefined);
  assert.equal(d.scripts.inlineCount, 1);
  assert.deepEqual(d.cookies, [{ name: 'ak_bmsc', domain: '.fmkorea.com' }]);
  assert.equal(JSON.stringify(d).includes('SECRET-VALUE'), false);
  assert.ok(d.requests.some((r) => r.type === 'document' && r.status === 429 && !r.url.includes('?')));
  assert.ok(rec.routeHandler);
});

test('diagnostics: 라우트에서 abort 한 요청은 aborted_by_monitor 로 구분된다', async () => {
  // 200 + 마커 없음으로 시작해 image 를 먼저 막고(=정상 시도 중), 같은 시도 안에서 마커가 보이는 경우
  const { browser, rec } = recordingBrowser({ status: 200, content: async () => MARKER_HTML });
  const origNewContext = browser.newContext;
  browser.newContext = async (o) => {
    const ctx = await origNewContext(o);
    const origNewPage = ctx.newPage;
    ctx.newPage = async () => {
      const page = await origNewPage();
      const origGoto = page.goto;
      page.goto = async () => {
        const r = await origGoto();
        routeCall(rec, 'image'); // 마커가 보이기 전 초기 이미지 요청 -> abort
        return r;
      };
      return page;
    };
    return ctx;
  };
  const config = pwConfig({ playwrightNavigationTimeoutMs: 500, playwrightChallengeWaitMs: 6000, maxPagesPerPoll: 1, playwrightBlockResources: true });
  __testing.installBrowser(browser, config);
  try {
    const out = await withFakeChallengeClock(() => captureLog(() => fetchLatestPosts(config).then((r) => r, (e) => e)));
    const d = parsedLogs(out.captured).find((e) => e.event === 'monitor.fetch.challenge.diagnostics');
    assert.ok(d.requests.some((r) => r.type === 'image' && r.abortedByMonitor === true && r.status === undefined));
    assert.equal(d.abortedBeforeUnblock, 1);
  } finally {
    __testing.resetBrowser();
  }
});

test('챌린지가 통과되면 diagnostics 로그는 나오지 않는다', async () => {
  let n = 0;
  const { logs } = await runRecording({
    version: '156.0.1.2',
    status: 430,
    content: async () => (++n === 1 ? MARKER_HTML : POSTS_HTML(8100005, '통과')),
  });
  assert.equal(logs.filter((e) => e.event === 'monitor.fetch.challenge').length, 1);
  assert.equal(logs.filter((e) => e.event === 'monitor.fetch.challenge.diagnostics').length, 0);
});

test('diagnostics: 어떤 비밀 문자열(쿼리·fragment·hidden value·인라인 스크립트·쿠키 값)도 로그에 남지 않는다', async () => {
  const html = `<html><head><title>확인 중</title><meta http-equiv="Refresh" content="5"></head><body>
    에펨코리아 보안 시스템 접속 확인 중입니다
    <form action="/verify?formq=SECRET_FORMQ#SECRET_FRAG" method="post"><input type="hidden" name="tok" value="SECRET_HIDDEN"><input name="x" type="text"></form>
    <iframe src="https://c.example.com/f?ifq=SECRET_IFRAME"></iframe>
    <script src="https://cdn.example.com/a.js?v=SECRET_SCRIPTQ"></script>
    <script>var t = "SECRET_INLINE";</script></body></html>`;
  const { rec, logs } = await runRecording({
    status: 429,
    content: async () => html,
    cookies: async () => [{ name: 'ak_bmsc', value: 'SECRET_COOKIE', domain: '.fmkorea.com', path: '/' }],
  }, {
    boardUrls: ['https://www.fmkorea.com/index.php?mid=a&token=SECRET_CANDIDATE'],
    boardUrl: 'https://www.fmkorea.com/index.php?mid=a&token=SECRET_CANDIDATE',
  });
  assert.ok(rec.routeHandler);
  const diag = logs.filter((e) => e.event === 'monitor.fetch.challenge.diagnostics');
  assert.equal(diag.length, 1);
  const d = diag[0];
  const text = JSON.stringify(d);
  for (const secret of ['SECRET_CANDIDATE', 'SECRET_FORMQ', 'SECRET_FRAG', 'SECRET_HIDDEN', 'SECRET_IFRAME', 'SECRET_SCRIPTQ', 'SECRET_INLINE', 'SECRET_COOKIE']) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(d.url, 'https://www.fmkorea.com/index.php');
  assert.equal(d.finalUrl, 'https://www.fmkorea.com/final');
  assert.equal(d.metaRefresh, true);
  assert.deepEqual(d.scripts.external, ['https://cdn.example.com/a.js']);
  assert.equal(d.scripts.inlineCount, 1);
  assert.deepEqual(d.iframes, ['https://c.example.com/f']);
  assert.deepEqual(d.forms, [{ action: 'https://www.fmkorea.com/verify', inputs: [{ name: 'tok', type: 'hidden' }, { name: 'x', type: 'text' }] }]);
});

test('diagnostics: 마감까지 남은 시간이 없으면 쿠키 수집을 건너뛰고 축약 로그를 남긴다', async () => {
  let cookieCalls = 0;
  __testing.setAttemptSlackMs(0);
  try {
    const { logs } = await runRecording(
      {
        status: 429,
        content: async () => MARKER_HTML,
        cookies: async () => { cookieCalls += 1; return []; },
      },
      { playwrightNavigationTimeoutMs: 100, playwrightWaitAfterLoadMs: 0, playwrightChallengeWaitMs: 5200 }
    );
    const d = logs.find((e) => e.event === 'monitor.fetch.challenge.diagnostics');
    assert.ok(d, 'diagnostics 로그는 남는다');
    assert.equal(d.cookiesSkipped, true);
    assert.equal(d.cookies, undefined);
    assert.equal(cookieCalls, 0);
  } finally {
    __testing.setAttemptSlackMs(20_000);
  }
});

test('goto 430 뒤 메인 프레임이 200 게시판으로 바뀌면 통과', async () => {
  let rec;
  let n = 0;
  const { browser, rec: r } = recordingBrowser({
    status: 430,
    content: async () => {
      if (++n === 1) return '<html><body>잠시 기다리면 접속됩니다</body></html>';
      rec.emitNav(200);
      return POSTS_HTML(8200001, '통과');
    },
  });
  rec = r;
  const config = pwConfig({ playwrightNavigationTimeoutMs: 500, playwrightChallengeWaitMs: 6000, maxPagesPerPoll: 1 });
  __testing.installBrowser(browser, config);
  try {
    const out = await withFakeChallengeClock(() => captureLog(() => fetchLatestPosts(config)));
    assert.equal(out.result.blocked, false);
    assert.equal(out.result.posts.length, 1);
  } finally {
    __testing.resetBrowser();
  }
});

for (const abortOnBlock of [true, false]) {
  test(`goto 430 뒤 200 으로 전환된 게시판이 HTML 상한을 넘으면 차단이 아니라 거부로 처리한다 (abortOnBlock=${abortOnBlock})`, async () => {
    let rec;
    let visited = '';
    let reads = 0;
    const tooDeep = `<html><body><a href="/8200002">통과 특가</a>${'<div>'.repeat(300)}</body></html>`;
    const { browser, rec: r } = recordingBrowser({
      status: 430,
      evaluate: async () => ({ html: tooDeep, status: 200 }),
      content: async () => {
        // 첫 보드만 넘치는 페이지, 다음 보드는 정상 게시판.
        if (++reads === 1) return BLANK;
        rec.emitNav(200);
        return visited.includes('deep') ? tooDeep : BOARD;
      },
    });
    rec = r;
    const newContext = browser.newContext;
    browser.newContext = async (options) => {
      const context = await newContext(options);
      const newPage = context.newPage;
      context.newPage = async () => {
        const page = await newPage();
        const goto = page.goto;
        page.goto = async (url, gotoOptions) => {
          visited = url;
          return goto(url, gotoOptions);
        };
        return page;
      };
      return context;
    };
    const config = pwConfig({
      abortOnBlock,
      boardUrls: ['https://www.fmkorea.com/deep', 'https://www.fmkorea.com/hotdeal'],
      playwrightNavigationTimeoutMs: 500,
      playwrightChallengeWaitMs: 6000,
      maxPagesPerPoll: 1,
    });
    __testing.installBrowser(browser, config);
    try {
      const { captured, result } = await withFakeChallengeClock(() => captureLog(() => fetchLatestPosts(config)));
      const logs = parsedLogs(captured);
      assert.equal(result.blocked, false);
      assert.equal(result.posts.length, 1);
      assert.equal(logs.filter((e) => e.event === 'monitor.fetch.blocked').length, 0);
      assert.equal(logs.filter((e) => e.event === 'monitor.parse.html_rejected').length, 1);
      // 게시판을 확인한 것이 아니므로 passed 가 아니다.
      assert.equal(logs.find((e) => e.event === 'monitor.fetch.challenge').outcome, 'rejected');
    } finally {
      __testing.resetBrowser();
    }
  });

  test(`상한을 넘어도 전환 증거가 없거나 마커가 남으면 차단이다 (abortOnBlock=${abortOnBlock})`, async () => {
    const tooDeep = `<html><body>${'<div>'.repeat(300)}</body></html>`;
    for (const body of [tooDeep, `${MARKER_HTML}${'<div>'.repeat(300)}`]) {
      const { result, logs, counts } = await runStatusCase(430, [body], { waitMs: 6000, abortOnBlock });
      assert.ok(result instanceof Error);
      assert.equal(result instanceof AntiBotBlockedError, abortOnBlock);
      assert.deepEqual(counts, { passed: 0, timeout: 1 });
      assert.equal(logs.filter((e) => e.event === 'monitor.fetch.blocked').length, 1);
    }
  });
}

const OVER_LIMIT_NO_MARKER = `<html><body>잠시 기다리면 접속됩니다${'<div>'.repeat(300)}</body></html>`;

const runLateNavigationCase = async ({ abortOnBlock, emitDuringRead }) => {
  let rec;
  const { browser, rec: r } = recordingBrowser({
    status: 430,
    content: async () => {
      // 200 응답은 왔지만 문서는 아직 바뀌지 않아 이전 본문이 읽힌다.
      if (emitDuringRead) rec.emitNav(200);
      return OVER_LIMIT_NO_MARKER;
    },
    // 진단 수집 중(대기가 끝난 뒤) 200 이 관측된다.
    cookies: async () => { rec.emitNav(200); return []; },
    evaluate: async () => ({ html: OVER_LIMIT_NO_MARKER, status: 430 }),
  });
  rec = r;
  const config = pwConfig({ abortOnBlock, playwrightNavigationTimeoutMs: 500, playwrightChallengeWaitMs: 6000, maxPagesPerPoll: 1 });
  __testing.installBrowser(browser, config);
  try {
    const { captured, result } = await withFakeChallengeClock(() =>
      captureLog(() => fetchLatestPosts(config).then((value) => value, (error) => error))
    );
    return { result, logs: parsedLogs(captured) };
  } finally {
    __testing.resetBrowser();
  }
};

for (const abortOnBlock of [true, false]) {
  for (const emitDuringRead of [false, true]) {
    test(`이전 문서의 본문을 나중 200 으로 통과시키지 않는다 (abortOnBlock=${abortOnBlock}, 읽는 중=${emitDuringRead})`, async () => {
      const { result, logs } = await runLateNavigationCase({ abortOnBlock, emitDuringRead });
      assert.ok(result instanceof Error);
      assert.equal(result instanceof AntiBotBlockedError, abortOnBlock);
      assert.equal(logs.filter((e) => e.event === 'monitor.fetch.blocked').length, 1);
      assert.equal(logs.filter((e) => e.event === 'monitor.parse.html_rejected').length, 0);
    });
  }
}

test('첫 판정의 문서 스냅샷이 응답하지 않으면 마감 초과로 브라우저를 버린다', async () => {
  const { browser } = recordingBrowser({
    status: 430,
    content: async () => OVER_LIMIT_NO_MARKER,
    evaluate: () => new Promise(() => {}),
  });
  const config = pwConfig({ abortOnBlock: true, playwrightNavigationTimeoutMs: 50, playwrightChallengeWaitMs: 6000, maxPagesPerPoll: 1 });
  __testing.installBrowser(browser, config);
  try {
    const { captured, result } = await captureLog(() => fetchLatestPosts(config).then((value) => value, (error) => error));
    assert.ok(result instanceof AntiBotBlockedError); // 430 증거는 그대로 남는다
    assert.equal(parsedLogs(captured).filter((e) => e.event === 'monitor.fetch.deadline').length, 1);
  } finally {
    __testing.resetBrowser();
  }
});

test('대기 중 판정은 남은 대기 시간을 받고, 그 시간을 넘기면 timeout 으로 끝난다', async () => {
  let clock = 0;
  const budgets = [];
  const waited = await waitForChallengeToClear({ content: async () => 'x' }, 'x', {
    maxWaitMs: 1000,
    intervalMs: 400,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    isCleared: async (_body, remainingMs) => {
      budgets.push(remainingMs);
      if (budgets.length === 2) throw new DeadlineExceededError('document snapshot');
      return false;
    },
  });
  assert.deepEqual(budgets, [600, 200]);
  assert.equal(waited.outcome, 'timeout');
});

test('파싱 중의 상한 거부가 아닌 오류는 HTML 거부로 삼키지 않고 그대로 던진다', async () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = adapter.createElement;
  globalThis.fetch = async () => new Response(boardHtml, { status: 200 });
  adapter.createElement = () => { throw new TypeError('adapter broke'); };
  try {
    const { captured, result } = await captureLog(() =>
      fetchLatestPosts(guardConfig(['https://www.fmkorea.com/hotdeal'])).then((value) => value, (error) => error)
    );
    assert.ok(result instanceof TypeError, String(result));
    assert.equal(parsedLogs(captured).filter((e) => e.event === 'monitor.parse.html_rejected').length, 0);
  } finally {
    adapter.createElement = originalCreate;
    globalThis.fetch = originalFetch;
  }
});

const nativeLifecycleBrowser = ({ content, goto, createDelayMs = 0, closeDelayMs = 0 } = {}) => {
  const targets = new Map([['preserved', { targetId: 'preserved', type: 'page' }]]);
  const closedTargets = [];
  const disconnects = [];
  const page = {
    on: () => {},
    mainFrame: () => ({}),
    evaluate: async () => 'native-agent',
    goto: goto ?? (async () => ({ status: () => 200 })),
    content: content ?? (async () => POSTS_HTML(8300001, 'native')),
    close: async () => { targets.delete('root'); },
  };
  const context = {
    newPage: async () => {
      if (createDelayMs) await new Promise((resolve) => setTimeout(resolve, createDelayMs));
      targets.set('root', { targetId: 'root', type: 'page' });
      targets.set('popup', { targetId: 'popup', openerId: 'root', type: 'page' });
      targets.set('grandchild', { targetId: 'grandchild', openerId: 'popup', type: 'page' });
      return page;
    },
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { targetId: 'root' } }),
      detach: async () => {},
    }),
  };
  const browser = {
    isConnected: () => true,
    contexts: () => [context],
    close: async () => { disconnects.push([...targets.keys()]); },
    newBrowserCDPSession: async () => ({
      send: async (method, params) => {
        if (method === 'Target.getTargets') return { targetInfos: [...targets.values()] };
        if (closeDelayMs) await new Promise((resolve) => setTimeout(resolve, closeDelayMs));
        closedTargets.push(params.targetId);
        targets.delete(params.targetId);
        return { success: true };
      },
      detach: async () => {},
    }),
  };
  return { browser, targets, closedTargets, disconnects };
};

const nativeLifecycleConfig = (overrides = {}) => pwConfig({
  playwrightCdpEndpoint: 'http://native-browser.test:9222',
  playwrightWaitAfterLoadMs: 0,
  playwrightChallengeWaitMs: 0,
  playwrightNavigationTimeoutMs: 30,
  maxPagesPerPoll: 1,
  ...overrides,
});

test('native cleanup closes backend popup descendants even without Playwright popup events', async () => {
  const fake = nativeLifecycleBrowser();
  const config = nativeLifecycleConfig();
  __testing.installBrowser(fake.browser, config);
  try {
    const { result } = await captureLog(() => fetchLatestPosts(config));
    assert.equal(result.posts.length, 1);
    assert.deepEqual([...fake.targets.keys()], ['preserved']);
    assert.deepEqual(new Set(fake.closedTargets), new Set(['root', 'popup', 'grandchild']));
    assert.equal(fake.disconnects.length, 0, 'normal cleanup retains the native connection');
  } finally {
    __testing.resetBrowser();
  }
});

test('native content deadline closes owned targets before disconnect and discards only once', async () => {
  const fake = nativeLifecycleBrowser({ content: () => new Promise(() => {}) });
  const config = nativeLifecycleConfig();
  __testing.installBrowser(fake.browser, config);
  try {
    const { result } = await captureLog(() => fetchLatestPosts(config).catch((error) => error));
    assert.ok(result instanceof Error);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(fake.disconnects, [['preserved']]);
    assert.equal(fake.closedTargets.length, 3);
  } finally {
    __testing.resetBrowser();
  }
});

test('native outer deadline returns promptly while pending tab creation is cleaned before disconnect', async () => {
  const fake = nativeLifecycleBrowser({ createDelayMs: 250, closeDelayMs: 200 });
  const config = nativeLifecycleConfig();
  __testing.installBrowser(fake.browser, config);
  __testing.setAttemptSlackMs(20);
  try {
    const started = Date.now();
    const { result } = await captureLog(() => fetchLatestPosts(config).catch((error) => error));
    assert.ok(result instanceof Error);
    assert.ok(Date.now() - started < 200, 'outer deadline must not wait for tab cleanup');
    assert.deepEqual(fake.disconnects, [], 'do not disconnect before pending tab creation finishes');
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.deepEqual([...fake.targets.keys()], ['preserved']);
    assert.deepEqual(fake.disconnects, [['preserved']]);
  } finally {
    __testing.setAttemptSlackMs(20_000);
    __testing.resetBrowser();
  }
});

const guardConfig = (boardUrls) => ({
  boardUrl: boardUrls[0],
  boardUrls,
  boardMirrorFallback: false,
  ddosCheckCandidate: false,
  crawlMode: 'http',
  requestIntervalMs: 0,
  requestTimeoutMs: 5000,
  maxPagesPerPoll: 1,
  maxItemsPerPoll: 30,
});

const boardHtml = `<html><body><table><tbody>
  <tr><td class="title"><a href="/9564843258">삼다수 😀 특가 [3]</a></td><td><span class="time">12:30</span></td></tr>
  <tr><td class="title"><a href="/9564843259">RTX 4080 오픈딜</a></td><td><time datetime="2026-01-02T03:04:05Z">어제</time></td></tr>
</tbody></table></body></html>`;

const unbounded = (html) => serialize(parse(html, { treeAdapter: adapter }), { treeAdapter: adapter });

test('loadBoundedHtml parses normal and limit-sized pages exactly like unbounded parse5', () => {
  for (const html of [
    boardHtml,
    `<ul>${'<li></li>'.repeat(2000)}</ul>`,
    `${'<b>'.repeat(250)}x`,
  ]) {
    assert.equal(loadBoundedHtml(html).html(), unbounded(html));
  }
});

test('loadBoundedHtml rejects oversized, deeply nested and very wide documents', () => {
  assert.throws(() => loadBoundedHtml('x'.repeat(5_000_001)), /too large/);
  assert.throws(() => loadBoundedHtml('<b>'.repeat(20_000)), /nested too deeply/);
  assert.throws(() => loadBoundedHtml(`<a>${'<i></i>'.repeat(2001)}</a>`), /too many sibling/);
});

test('loadBoundedHtml replaces lone surrogates that would crash parse5', () => {
  assert.equal(loadBoundedHtml('<p>\uDC00\uDC00</p>')('p').text(), '\uFFFD\uFFFD');
});

test('fetchLatestPosts skips a hostile board page and keeps collecting from the others', async () => {
  const originalFetch = globalThis.fetch;
  const hostile = `<a href="/9564843000">${'<b>'.repeat(20_000)}deep</a>`;
  // Response 는 UTF-8 로 바꾸며 surrogate 를 없애므로, 브라우저 content() 처럼 문자열을 그대로 돌려준다.
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).includes('hostile') ? hostile : boardHtml),
  });

  try {
    const { posts } = await fetchLatestPosts(guardConfig([
      'https://www.fmkorea.com/hostile',
      'https://www.fmkorea.com/hotdeal',
    ]));
    assert.deepStrictEqual(posts.map((post) => [post.id, post.title]), [
      ['fmkorea-post:9564843258', '삼다수 😀 특가 [3]'],
      ['fmkorea-post:9564843259', 'RTX 4080 오픈딜'],
    ]);
    await assert.rejects(
      fetchLatestPosts(guardConfig(['https://www.fmkorea.com/hostile'])),
      /rejected html: html nested too deeply/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('loadBoundedHtml limits: element depth 256/257, siblings 2000/2001, length limit/limit+1', () => {
  // html(1) > body(2) > div(3..)
  const divs = (depth) => '<div>'.repeat(depth - 2);
  assert.ok(loadBoundedHtml(`${divs(256)}text<!--comment-->`));
  assert.throws(() => loadBoundedHtml(divs(257)), /nested too deeply/);
  // 빈 요소는 파서 스택에 쌓이지 않아 완성된 트리에서 잡는다.
  assert.ok(loadBoundedHtml(`${divs(255)}<br>`));
  assert.throws(() => loadBoundedHtml(`${divs(256)}<br>`), /nested too deeply/);

  assert.ok(loadBoundedHtml(`<ul>${'<li></li> <!---->'.repeat(2000)}</ul>`));
  assert.throws(() => loadBoundedHtml(`<ul>${'<li></li>'.repeat(2001)}</ul>`), /too many sibling/);
  // foster parenting 으로 table 앞에 들어가는 요소도 센다(table 이 body 의 자식 하나를 차지한다).
  assert.ok(loadBoundedHtml(`<table>${'<i></i>'.repeat(1999)}`));
  assert.throws(() => loadBoundedHtml(`<table>${'<i></i>'.repeat(2000)}`), /too many sibling/);

  assert.ok(loadBoundedHtml('x'.repeat(5_000_000)));
  assert.throws(() => loadBoundedHtml('x'.repeat(5_000_001)), /too large/);
});

test('loadBoundedHtml keeps the DOM of misnested and table markup identical to unbounded parse5', () => {
  for (const html of [
    boardHtml,
    '<b><p>1</b>2</p><a href="/1"><div><a href="/2">3</a></div></a>',
    '<table><div>fostered</div>text<tr><td><b>x</table>y',
    '<template><tr><td>t</td></tr></template><select><option>a<option>b</select><svg><g/></svg>',
  ]) {
    assert.equal(loadBoundedHtml(html).html(), unbounded(html));
  }
});

// <p> 안에 닫지 않은 서식 태그를 쌓으면 이후 <p> 마다 parse5 가 전부 다시 만든다.
const formattingBomb = (blocks) =>
  `<p>${Array.from({ length: 240 }, (_, i) => `<b a=${i}>`).join('')}</p>` +
  `<div>${'<p>x</p>'.repeat(1999)}</div>`.repeat(blocks);

test('loadBoundedHtml limits total elements: 50000/50001, including recreated formatting elements', () => {
  // html·head·body 3개 + div 26개 + i
  const page = (elements) => {
    let rest = elements - 3 - 26;
    let html = '';
    for (let i = 0; i < 26; i += 1) {
      const n = Math.min(rest, 1999);
      html += `<div>${'<i></i>'.repeat(n)}</div>`;
      rest -= n;
    }
    assert.equal(rest, 0);
    return html;
  };
  assert.equal(loadBoundedHtml(page(50_000))('*').length, 50_000);
  assert.throws(() => loadBoundedHtml(page(50_001)), { name: 'HtmlRejectedError', message: /too many elements/ });
  for (const blocks of [1, 10]) {
    assert.throws(() => loadBoundedHtml(formattingBomb(blocks)), /too many elements/);
  }
});
