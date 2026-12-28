import { parse } from 'parse5';
import { adapter as htmlTreeAdapter } from 'parse5-htmlparser2-tree-adapter';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { AppConfig } from './config.js';
import { createQuery, type DomQuery } from './dom.js';
import { HotdealPost } from './types.js';
import { logger } from './logger.js';
import { metrics } from './metrics.js';

let sharedBrowser: Browser | undefined;
let sharedBrowserConfig: string | undefined;
let sharedBrowserCreatedAt = 0;
const BROWSER_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24시간마다 브라우저 재생성

// 같은 기기 설정에서는 컨텍스트를 유지해 쿠키·localStorage·IndexedDB·HTTP 캐시를 이어 쓴다.
// 요청이 끝나면 탭만 닫는다. 차단 응답의 쿠키 갱신/삭제도 브라우저가 그대로 관리한다.
// 브라우저 교체·종료 시 컨텍스트도 함께 폐기하며 디스크에는 저장하지 않는다.
const browserContexts = new Map<string, BrowserContext>();
const nativeAttemptCleanups = new WeakMap<Browser, Set<() => Promise<void>>>();
const browserDisposals = new WeakMap<Browser, Promise<void>>();

const getBrowserConfigKey = (config: AppConfig): string =>
  JSON.stringify({
    wsEndpoint: config.playwrightWsEndpoint,
    cdpEndpoint: config.playwrightCdpEndpoint,
    headless: config.playwrightHeadless,
    executablePath: config.playwrightExecutablePath,
  });

const getSharedBrowser = async (config: AppConfig): Promise<Browser> => {
  const key = getBrowserConfigKey(config);

  const isExpired = Date.now() - sharedBrowserCreatedAt > BROWSER_MAX_AGE_MS;
  if (sharedBrowser?.isConnected() && sharedBrowserConfig === key && !isExpired) {
    return sharedBrowser;
  }

  if (sharedBrowser) {
    await discardSharedBrowser(sharedBrowser);
  }
  browserContexts.clear();

  const mod = await import('playwright-core');
  const chromium = mod.chromium;

  if (config.playwrightCdpEndpoint) {
    // 일반 Chromium의 기본 프로필에 연결한다. UA·기기·미디어 설정을 덮어쓰지 않는다.
    sharedBrowser = await chromium.connectOverCDP(config.playwrightCdpEndpoint, {
      noDefaults: true,
      timeout: config.playwrightNavigationTimeoutMs,
    });
  } else if (config.playwrightWsEndpoint) {
    sharedBrowser = await chromium.connect(config.playwrightWsEndpoint);
  } else {
    let executablePath = config.playwrightExecutablePath;
    let launchArgs = process.platform === 'linux'
      ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      : [];

    // Lambda: use @sparticuz/chromium-min when no explicit executable path is set
    if (!executablePath) {
      try {
        const sparticuz = (await import('@sparticuz/chromium-min')).default;
        executablePath = await sparticuz.executablePath();
        launchArgs = sparticuz.args;
      } catch {
        // Not available — fall back to playwright-core default resolution
      }
    }

    sharedBrowser = await chromium.launch({
      headless: config.playwrightHeadless,
      executablePath,
      args: launchArgs,
    });
  }

  sharedBrowserConfig = key;
  sharedBrowserCreatedAt = Date.now();

  const launched = sharedBrowser;
  launched.on('disconnected', () => {
    // 이미 버려진 옛 브라우저의 늦은 disconnected 가 새 브라우저 참조를 지우지 않게 한다.
    if (sharedBrowser !== launched) {
      return;
    }
    sharedBrowser = undefined;
    sharedBrowserConfig = undefined;
    sharedBrowserCreatedAt = 0;
    browserContexts.clear();
  });

  return launched;
};

/**
 * 응답 없는 브라우저를 버린다: 참조를 즉시 비워 다음 요청이 새로 만들게 하고,
 * 세션 참조도 비운다. close 는 기다리지 않고(멈출 수 있음) 실패는 무시한다.
 */
const discardSharedBrowser = (target?: Browser): Promise<void> => {
  // 시도가 시작할 때 쓴 브라우저(target)가 이미 교체됐다면 그 옛 브라우저만 닫는다 —
  // 새 공유 브라우저와 세션은 옛 시도의 늦은 실패에 휘둘리면 안 된다.
  const browser = target ?? sharedBrowser;
  if (!target || target === sharedBrowser) {
    sharedBrowser = undefined;
    sharedBrowserConfig = undefined;
    sharedBrowserCreatedAt = 0;
    browserContexts.clear();
  }
  if (!browser) return Promise.resolve();
  const pending = browserDisposals.get(browser);
  if (pending) return pending;
  // CDP close() disconnects rather than terminating the independently launched
  // browser. Close our targets before disconnecting, without delaying an outer
  // deadline return. Repeated inner/finally/outer discards share this operation.
  const disposal = Promise.resolve().then(async () => {
    try {
      await raceWithDeadline(
        Promise.allSettled([...(nativeAttemptCleanups.get(browser) ?? [])].map((cleanup) => cleanup())),
        PLAYWRIGHT_CLEANUP_TIMEOUT_MS,
        'native attempts cleanup'
      );
    } catch {
      // A broken CDP connection must not prevent bounded disposal.
    }
    await raceWithDeadline(browser.close(), PLAYWRIGHT_CLEANUP_TIMEOUT_MS, 'browser.close').catch(() => {});
  }).catch(() => {});
  browserDisposals.set(browser, disposal);
  return disposal;
};

export class DeadlineExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadlineExceededError';
  }
}

/**
 * promise 를 ms 안에 끝나지 않으면 DeadlineExceededError 로 끊는다. 타이머는 항상 정리하고,
 * 진 쪽 promise 의 늦은 reject 가 unhandled rejection 이 되지 않게 noop catch 를 붙인다.
 */
export const raceWithDeadline = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DeadlineExceededError(`${label} exceeded ${Math.max(0, Math.round(ms))}ms`)),
      Math.max(0, ms)
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
};

export const closeSharedBrowser = async (): Promise<void> => {
  await discardSharedBrowser();
};

const MAX_PARENT_DEPTH = 4;
// 'ddosCheckOnly'는 원래 마커 목록에 있었지만 동시에 정상 요청에도 흔히
// 붙는 쿼리 파라미터 이름이다(collectUrlCandidates 참고). 정상 게시판 페이지가
// 자기 요청 URL(예: ...&ddosCheckOnly=1)을 canonical 링크나 form action으로
// 그대로 되돌려주면 이 문자열 하나만으로 차단 오탐이 난다. 실제 안티봇 페이지는
// 항상 한글 차단 문구를 동반하므로 그 문구만 신호로 남긴다.
const ANTI_BOT_MARKERS = ['에펨코리아 보안 시스템', '수동 접속 갱신'];

// 외부 HTML 파싱 상한. 파싱과 조회는 동기 실행이라 거대하거나 병적인 문서는 폴링과 lease 갱신을 멈추고,
// 깊은 중첩·서식 요소 재생성은 스택과 힙을 소진한다. 라이브러리의 수정과 별개로 입력 쪽에서 끊는다.
const MAX_HTML_LENGTH = 5_000_000;
const MAX_DOM_DEPTH = 256;
const MAX_ELEMENT_CHILDREN = 2000;
// 문서 전체에서 파서가 만드는 요소 수(닫지 않은 서식 태그를 다시 만든 것 포함). 위 두 상한 안에서도
// 서식 요소 재생성으로 입력 18KB 가 요소 48만 개가 되고, 200KB 안팎이면 힙이 바닥난다.
const MAX_ELEMENTS = 50_000;

/** loadBoundedHtml 이 상한 때문에 파싱을 거부했다. 안티봇 차단과는 구분한다. */
export class HtmlRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HtmlRejectedError';
  }
}

const tooDeep = (): HtmlRejectedError => new HtmlRejectedError(`html nested too deeply: > ${MAX_DOM_DEPTH}`);

/** 외부에서 받은 HTML 은 반드시 이 함수로 파싱한다. 상한을 넘으면 HtmlRejectedError 를 던진다. */
export const loadBoundedHtml = (html: string): DomQuery => {
  if (html.length > MAX_HTML_LENGTH) {
    throw new HtmlRejectedError(`html too large: ${html.length} > ${MAX_HTML_LENGTH}`);
  }

  // parse5 는 깊은 중첩·foster parenting 에서 입력 길이의 제곱 시간이 걸려, 파싱이 끝난 뒤의 검사로는 막지 못한다.
  // 트리를 만드는 도중에 열린 요소 수와 부모별 자식 요소 수를 세어 넘는 즉시 끊는다.
  let openElements = 0;
  let createdElements = 0;
  const elementChildren = new WeakMap<object, number>();
  type Adapter = typeof htmlTreeAdapter;
  const countChild = (parent: object, child: Parameters<Adapter['appendChild']>[1], delta: 1 | -1): void => {
    if (!htmlTreeAdapter.isElementNode(child)) {
      return;
    }
    const count = (elementChildren.get(parent) ?? 0) + delta;
    if (count > MAX_ELEMENT_CHILDREN) {
      throw new HtmlRejectedError(`html has too many sibling elements: > ${MAX_ELEMENT_CHILDREN}`);
    }
    elementChildren.set(parent, count);
  };
  const treeAdapter: Adapter = {
    ...htmlTreeAdapter,
    createElement(tagName, namespace, attrs) {
      createdElements += 1;
      if (createdElements > MAX_ELEMENTS) {
        throw new HtmlRejectedError(`html has too many elements: > ${MAX_ELEMENTS}`);
      }
      return htmlTreeAdapter.createElement(tagName, namespace, attrs);
    },
    appendChild(parent, child) {
      countChild(parent, child, 1);
      htmlTreeAdapter.appendChild(parent, child);
    },
    insertBefore(parent, child, reference) {
      countChild(parent, child, 1);
      htmlTreeAdapter.insertBefore(parent, child, reference);
    },
    detachNode(node) {
      if (node.parent) {
        countChild(node.parent, node, -1);
      }
      htmlTreeAdapter.detachNode(node);
    },
    onItemPush() {
      openElements += 1;
      if (openElements > MAX_DOM_DEPTH) {
        throw tooDeep();
      }
    },
    onItemPop() {
      openElements -= 1;
    },
  };
  // 정상 문자열(surrogate pair)은 그대로 두고 짝 없는 것만 U+FFFD 로 바꾼다.
  const document = parse(html.replace(/\p{Surrogate}/gu, '\uFFFD'), { treeAdapter });
  const $ = createQuery(document);

  // 빈 요소(void)나 파서가 옮긴 노드는 열린 요소 수와 어긋나므로 완성된 트리의 요소 깊이를 다시 본다.
  // 검사 자체가 스택을 넘지 않도록 재귀 없이 순회한다.
  const stack: Array<{ node: typeof document | (typeof document)['children'][number]; depth: number }> = [{ node: document, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!('children' in node)) {
      continue;
    }
    for (const child of node.children) {
      const childDepth = 'attribs' in child ? depth + 1 : depth;
      if (childDepth > MAX_DOM_DEPTH) {
        throw tooDeep();
      }
      stack.push({ node: child, depth: childDepth });
    }
  }
  return $;
};

const toIso = (value: Date): string => value.toISOString();

export const normalizeKeywordText = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\p{P}\p{S}\s]+/gu, '');

const scoreExtractedTitle = (title: string): number => {
  const clean = title.trim();
  if (!clean) {
    return 0;
  }

  if (/^추천\s*-?\d+$/u.test(clean)) {
    return 1;
  }

  if (/^\d+$/u.test(clean)) {
    return 1;
  }

  if (/^(무료|무배)$/u.test(clean)) {
    return 1;
  }

  return clean.length;
};

export const keywordMatchesTitle = (title: string, keyword: string): boolean => {
  const normalizedKeyword = normalizeKeywordText(keyword);
  if (!normalizedKeyword) {
    return false;
  }

  const normalizedTitle = normalizeKeywordText(title);
  return normalizedTitle.includes(normalizedKeyword);
};

const isLikelyPostUrl = (url: string): boolean => {
  if (!url) {
    return false;
  }

  // 카테고리 보드의 글 링크는 쿼리에 category=<숫자> 필터가 붙는다. 그 파라미터만 토큰 검사에서 뺀다.
  // act= 가 붙은 링크는 글 열람이 아니라 동작(글쓰기·로그인 등) 링크라 거부한다.
  let target = url;
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has('act')) {
      return false;
    }
    for (const [name, value] of [...parsed.searchParams.entries()]) {
      if (name.toLowerCase() === 'category' && /^\d+$/.test(value)) {
        parsed.searchParams.delete(name, value);
      }
    }
    target = parsed.toString();
  } catch {
    // URL 파싱 실패 시 원문 그대로 검사한다.
  }

  const lower = target.toLowerCase();
  const blocked = ['login', 'member', 'search', 'logout', 'mypage', 'tag', 'category'];
  if (blocked.some((token) => lower.includes(token))) {
    return false;
  }

  return /fmkorea\.com/.test(lower);
};

const normalizeUrl = (baseUrl: string, raw: string): string => {
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
};

const parseRelativeDate = (value: string, now: Date): string | undefined => {
  const compact = value.trim().replace(/\s+/g, '');

  if (compact === '방금' || compact === '방금전') {
    return toIso(now);
  }

  const relativeMatch = compact.match(/(\d+)(초|분|시간|일)전/);
  if (!relativeMatch) {
    return undefined;
  }

  const amount = Number.parseInt(relativeMatch[1], 10);
  if (Number.isNaN(amount)) {
    return undefined;
  }

  const unit = relativeMatch[2];
  const multiplier =
    unit === '초'
      ? 1_000
      : unit === '분'
        ? 60_000
        : unit === '시간'
          ? 3_600_000
          : 86_400_000;

  return toIso(new Date(now.getTime() - amount * multiplier));
};

// exported for KST 파싱 회귀 테스트 (tests/kst/dateParsing.test.js) — 그 외 호출부는 여전히 내부용이다.
export const parseDateToken = (value: string, now: Date): string | undefined => {
  const candidate = value.trim();
  if (!candidate) {
    return undefined;
  }

  const compact = candidate.replace(/\s+/g, '');

  const koreanYearMatch = candidate.match(/(20\d{2})년\s*(\d{1,2})월\s*(\d{1,2})일(?:\s*(\d{1,2})시\s*(\d{1,2})분?)?/);
  if (koreanYearMatch) {
    const [, year, month, day, hour = '0', minute = '0'] = koreanYearMatch;
    const parsed = new Date(
      Number.parseInt(year, 10),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
      Number.parseInt(hour, 10),
      Number.parseInt(minute, 10)
    );
    if (!Number.isNaN(parsed.getTime())) {
      return toIso(parsed);
    }
  }

  const koreanMonthDayMatch = candidate.match(/(?<!\d)(\d{1,2})월\s*(\d{1,2})일(?:\s*(\d{1,2})시\s*(\d{1,2})분?)?(?!\d)/);
  if (koreanMonthDayMatch) {
    const [, month, day, hour = '0', minute = '0'] = koreanMonthDayMatch;
    const parsed = new Date(
      now.getFullYear(),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
      Number.parseInt(hour, 10),
      Number.parseInt(minute, 10)
    );
    if (!Number.isNaN(parsed.getTime())) {
      return toIso(parsed);
    }
  }

  const relative = parseRelativeDate(compact, now);
  if (relative) {
    return relative;
  }

  const todayMatch = compact.match(/(오늘)(?:(\d{1,2}):(\d{2}))?/);
  if (todayMatch) {
    const parsed = new Date(now);
    if (todayMatch[2] && todayMatch[3]) {
      parsed.setHours(Number.parseInt(todayMatch[2], 10), Number.parseInt(todayMatch[3], 10), 0, 0);
    }

    return toIso(parsed);
  }

  const yesterdayMatch = compact.match(/(어제)(?:(\d{1,2}):(\d{2}))?/);
  if (yesterdayMatch) {
    const parsed = new Date(now);
    parsed.setDate(parsed.getDate() - 1);
    if (yesterdayMatch[2] && yesterdayMatch[3]) {
      parsed.setHours(Number.parseInt(yesterdayMatch[2], 10), Number.parseInt(yesterdayMatch[3], 10), 0, 0);
    }

    return toIso(parsed);
  }

  // year/monthDay 는 koreanYearMatch/koreanMonthDayMatch 처럼 공백을 남긴 candidate 로 매칭한다.
  // compact 는 모든 공백을 지우는데, 뒤이은 `\s+(hour):(minute)` 그룹이 그 공백을 전제로 하므로
  // compact 로 매칭하면 "2026.08.31 15:00" 같은 흔한 표기에서 시각이 항상 누락되고 00:00 으로 떨어졌다.
  const yearMatch = candidate.match(/(20\d{2})[\-\/.](\d{1,2})[\-\/.](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (yearMatch) {
    const [, year, month, day, hour = '0', minute = '0'] = yearMatch;
    const parsed = new Date(
      Number.parseInt(year, 10),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
      Number.parseInt(hour, 10),
      Number.parseInt(minute, 10)
    );
    if (!Number.isNaN(parsed.getTime())) {
      return toIso(parsed);
    }
  }

  const monthDayMatch = candidate.match(/(?<!\d)(\d{1,2})[\-\/.](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?(?!\d)/);
  if (monthDayMatch) {
    const [, month, day, hour = '0', minute = '0'] = monthDayMatch;
    const parsed = new Date(
      now.getFullYear(),
      Number.parseInt(month, 10) - 1,
      Number.parseInt(day, 10),
      Number.parseInt(hour, 10),
      Number.parseInt(minute, 10)
    );
    if (!Number.isNaN(parsed.getTime())) {
      return toIso(parsed);
    }
  }

  const simpleTimeMatch = compact.match(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/);
  if (simpleTimeMatch) {
    const parsed = new Date(now);
    parsed.setHours(Number.parseInt(simpleTimeMatch[1], 10), Number.parseInt(simpleTimeMatch[2], 10), 0, 0);
    if (!Number.isNaN(parsed.getTime())) {
      return toIso(parsed);
    }
  }

  const onlyDigits = compact.replace(/[^0-9]/g, '');
  if (onlyDigits.length >= 10 && onlyDigits.length <= 16) {
    const numeric = Number.parseInt(onlyDigits, 10);
    if (!Number.isNaN(numeric)) {
      const ms = onlyDigits.length === 10 ? numeric * 1000 : numeric;
      const parsedEpoch = new Date(ms);
      if (
        !Number.isNaN(parsedEpoch.getTime()) &&
        parsedEpoch.getFullYear() >= 2020 &&
        parsedEpoch.getFullYear() <= 2035
      ) {
        return toIso(parsedEpoch);
      }
    }
  }

  return undefined;
};

const sleep = async (ms: number): Promise<void> => {
  if (ms <= 0) {
    return;
  }

  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/**
 * 안티봇 차단을 감지해 폴링 사이클을 중단했을 때 던지는 에러. 호출자(k8s 루프)가
 * 일반 실패와 구분해 긴 쿨다운을 적용하는 데 쓴다.
 */
export class AntiBotBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntiBotBlockedError';
  }
}

// 사이클 안에서 요청 사이 간격을 두기 위한 카운터. 첫 요청은 지연 없이 나간다.
type RequestPacer = { requestCount: number };

export const computeRequestDelayMs = (
  baseMs: number,
  jitterMs: number,
  random: () => number = Math.random
): number => Math.max(0, baseMs || 0) + Math.floor(random() * Math.max(0, jitterMs || 0));

const paceRequest = async (pacer: RequestPacer, config: AppConfig): Promise<void> => {
  if (pacer.requestCount > 0) {
    await sleep(computeRequestDelayMs(config.requestDelayMs, config.requestDelayJitterMs));
  }
  pacer.requestCount += 1;
};

const dedupeUrls = (urls: string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const url of urls) {
    if (seen.has(url)) {
      continue;
    }

    seen.add(url);
    result.push(url);
  }

  return result;
};

export const deriveBoardMirrors = (boardUrl: string): string[] => {
  try {
    const base = new URL(boardUrl);
    const host = base.hostname.toLowerCase();

    if (!host.endsWith('fmkorea.com')) {
      return [];
    }

    const baseHost = host.replace(/^www\./, '').replace(/^m\./, '');
    const mobileHost = `m.${baseHost}`;
    const desktopHost = `www.${baseHost}`;

    if (host === mobileHost) {
      const desktop = new URL(base.toString());
      desktop.hostname = desktopHost;
      return [desktop.toString()];
    }

    if (host === desktopHost) {
      const mobile = new URL(base.toString());
      mobile.hostname = mobileHost;
      return [mobile.toString()];
    }

    const mobile = new URL(base.toString());
    mobile.hostname = mobileHost;
    const desktop = new URL(base.toString());
    desktop.hostname = desktopHost;
    return dedupeUrls([mobile.toString(), desktop.toString()]);
  } catch {
    return [];
  }
};

const extractFmkoreaPostNumber = (link: string): string | undefined => {
  try {
    const parsed = new URL(link);
    if (parsed.hostname.toLowerCase().endsWith('fmkorea.com')) {
      const segments = parsed.pathname.split('/').filter(Boolean);
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        if (/^\d+$/.test(segments[i]!)) {
          return segments[i]!;
        }
      }

      for (const param of ['document_srl', 'no']) {
        const maybeNumber = parsed.searchParams.get(param);
        if (maybeNumber && /^\d+$/.test(maybeNumber)) {
          return maybeNumber;
        }
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
};

const normalizePostLink = (link: string): string => {
  const postNumber = extractFmkoreaPostNumber(link);
  if (!postNumber) {
    return link;
  }

  return `https://www.fmkorea.com/${postNumber}`;
};

const normalizePostId = (link: string): string => {
  const postNumber = extractFmkoreaPostNumber(link);
  if (postNumber) {
    return `fmkorea-post:${postNumber}`;
  }

  return link;
};

// normalizePostId 가 숫자 게시글 번호를 뽑아내지 못하면 링크를 id 로 그대로 돌려주는데,
// 그건 게시글이 아니라 게시판/목록 URL(예: /hotdeal)을 게시글로 착각했다는 신호다.
const POST_ID_PATTERN = /^fmkorea-post:\d+$/;
const isValidPostId = (id: string): boolean => POST_ID_PATTERN.test(id);

// 어떤 마커가 판정 근거였는지 돌려준다 — monitor.fetch.blocked 로그의 marker 필드에 쓴다.
const findBlockMarker = (body: string): string | undefined => {
  const lower = body.toLowerCase();
  return ANTI_BOT_MARKERS.find((marker) => lower.includes(marker.toLowerCase()));
};

const looksLikeBlocked = (body: string): boolean => findBlockMarker(body) !== undefined;

const buildRequestHeaders = (referer: string, userAgent: string): Record<string, string> => ({
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.5',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  Referer: referer,
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent': userAgent,
});

const addQueryParam = (url: string, key: string, value: string): string => {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(key, value);
    return parsed.toString();
  } catch {
    return `${url}${url.includes('?') ? '&' : '?'}${key}=${value}`;
  }
};

export const collectUrlCandidates = (
  url: string,
  page: number,
  includeDdosCheckCandidate = true
): string[] => {
  const pageUrl = page <= 1 ? url : addQueryParam(url, 'page', String(page));
  if (!includeDdosCheckCandidate) {
    return [pageUrl];
  }
  const candidates = [pageUrl, addQueryParam(pageUrl, 'ddosCheckOnly', '1')];
  return candidates.filter((candidate, index, list) => list.indexOf(candidate) === index);
};

type CandidateFetchResult = {
  body?: string;
  notes: string[];
  blocked: boolean;
  /** 브라우저 쪽 마감 초과(차단 증거 없음). 호출부는 남은 후보·미러·보드 시도를 중단한다. */
  deadlineExceeded?: boolean;
};

const BLOCK_STATUSES = new Set([403, 429, 430]);

const fetchCandidateByHttp = async (
  candidateUrl: string,
  referer: string,
  userAgent: string,
  timeoutMs: number
): Promise<{ body?: string; note: string; blocked: boolean }> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(candidateUrl, {
      headers: buildRequestHeaders(referer, userAgent),
      signal: controller.signal,
    });

    const body = await response.text();
    const marker = findBlockMarker(body);
    const blocked = BLOCK_STATUSES.has(response.status) || marker !== undefined;

    if (blocked) {
      logger.warn('anti-bot block detected', {
        event: 'monitor.fetch.blocked',
        url: candidateUrl,
        marker: marker ?? `http_status_${response.status}`,
      });
    }

    if (!response.ok) {
      return {
        note: `http failed status=${response.status}`,
        blocked,
      };
    }

    if (marker !== undefined) {
      return {
        note: 'http blocked by anti-bot page',
        blocked: true,
      };
    }

    return {
      body,
      note: 'http ok',
      blocked: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '알 수 없는 오류';
    return {
      note: `http request error: ${message}`,
      blocked: false,
    };
  } finally {
    clearTimeout(timeout);
  }
};

const CHALLENGE_POLL_INTERVAL_MS = 2000;
const CHALLENGE_SNIPPET_LENGTH = 400;

/** 챌린지 페이지 진단용: <title> 과 태그를 걷어낸 본문 앞부분. */
export const extractChallengeSnippet = (html: string): { title: string; snippet: string } => {
  try {
    const $ = loadBoundedHtml(html);
    const title = $('title').first().text().replace(/\s+/g, ' ').trim();
    $('script, style, noscript').remove();
    const snippet = $('body').text().replace(/\s+/g, ' ').trim().slice(0, CHALLENGE_SNIPPET_LENGTH);
    return { title, snippet };
  } catch {
    return { title: '', snippet: '' };
  }
};

export type ChallengeWaitResult = {
  body: string;
  outcome: 'passed' | 'timeout';
  waitedMs: number;
};

/**
 * 마커가 보이는 페이지를 열어둔 채 maxWaitMs 까지 intervalMs 간격으로 content() 를
 * 다시 읽어 마커가 사라지는지 본다(대기 페이지가 스스로 새로고침/리다이렉트하는 경우).
 * 네비게이션 중 content() 가 던지는 예외는 삼키고 계속 폴링한다.
 * sleep/now 는 테스트용 주입점.
 */
export const waitForChallengeToClear = async (
  page: { content(): Promise<string> },
  initialBody: string,
  options: {
    maxWaitMs: number;
    intervalMs?: number;
    /** 통과 판정. 기본은 마커가 없어졌는지. 상태코드 차단으로 시작한 시도는 게시판 본문까지 요구한다.
     * remainingMs 안에 끝내야 하며, 넘기면 DeadlineExceededError 를 던져 대기를 끝낸다. */
    isCleared?: (body: string, remainingMs: number) => boolean | Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  }
): Promise<ChallengeWaitResult> => {
  const isCleared = options.isCleared ?? ((candidate: string) => findBlockMarker(candidate) === undefined);
  const intervalMs = options.intervalMs ?? CHALLENGE_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const startedAt = now();
  let body = initialBody;

  while (now() - startedAt < options.maxWaitMs) {
    await sleep(Math.min(intervalMs, Math.max(0, options.maxWaitMs - (now() - startedAt))));
    const remainingMs = options.maxWaitMs - (now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    try {
      // page.content() 는 Playwright 쪽 타임아웃이 없어 멈출 수 있다 — 남은 대기 시간으로 끊는다.
      body = await raceWithDeadline(page.content(), remainingMs, 'page.content');
    } catch (error) {
      if (error instanceof DeadlineExceededError) {
        break;
      }
      continue;
    }
    try {
      if (await isCleared(body, Math.max(0, options.maxWaitMs - (now() - startedAt)))) {
        return { body, outcome: 'passed', waitedMs: now() - startedAt };
      }
    } catch (error) {
      if (error instanceof DeadlineExceededError) {
        break;
      }
      throw error;
    }
  }

  return { body, outcome: 'timeout', waitedMs: now() - startedAt };
};

// 컨텍스트 정리·쿠키 읽기처럼 Playwright 가 타임아웃을 주지 않는 호출의 개별 상한.
const PLAYWRIGHT_CLEANUP_TIMEOUT_MS = 5000;

/** Own one native tab and all targets opened from it, including popups whose
 * Playwright events have not yet reached this CDP connection. */
const createNativeAttempt = (browser: Browser, context: BrowserContext): {
  page: Promise<Page>;
  cleanup: () => Promise<void>;
} => {
  let protocol: CDPSession | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let cleanupRequested = false;
  const ownedPages = new Set<Page>();
  const ownedTargets = new Set<string>();
  const trackPage = (page: Page): void => {
    ownedPages.add(page);
    page.on('popup', trackPage);
    if (cleanupRequested) void page.close().catch(() => {});
  };

  // Register before creating the tab. A deadline while newPage() is pending
  // must wait for its late result (within the cleanup bound), not disconnect
  // first and strand the created target in the external profile.
  let pagePromise: Promise<Page>;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupRequested = true;
    // If creation returned a Page but target-ID capture stalled, there has not
    // been a navigation yet. Close that known owned blank tab best-effort too.
    if (ownedTargets.size === 0) {
      for (const page of ownedPages) void page.close().catch(() => {});
    }
    const cleanupEnd = Date.now() + PLAYWRIGHT_CLEANUP_TIMEOUT_MS;
    cleanupPromise = raceWithDeadline((async () => {
      await pagePromise.catch(() => {});
      if (protocol && ownedTargets.size > 0) {
        while (true) {
          if (Date.now() >= cleanupEnd) throw new DeadlineExceededError('native target cleanup exceeded deadline');
          const { targetInfos } = await protocol.send('Target.getTargets');
          // Keep ancestor IDs after closing them: a popup can outlive its opener.
          let foundDescendant = true;
          while (foundDescendant) {
            foundDescendant = false;
            for (const info of targetInfos) {
              if (info.openerId && ownedTargets.has(info.openerId) && !ownedTargets.has(info.targetId)) {
                ownedTargets.add(info.targetId);
                foundDescendant = true;
              }
            }
          }
          const remaining = targetInfos.filter((info) => ownedTargets.has(info.targetId));
          if (remaining.length === 0) break;
          await Promise.all(remaining.map(({ targetId }) => protocol!.send('Target.closeTarget', { targetId })));
          // Target.closeTarget acknowledges the request before target destruction.
          // Re-query until both roots and descendants disappear from Chromium.
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } else {
        await Promise.all([...ownedPages].map((page) => page.close()));
      }
    })(), PLAYWRIGHT_CLEANUP_TIMEOUT_MS, 'native targets cleanup').finally(() => {
      nativeAttemptCleanups.get(browser)?.delete(cleanup);
      if (protocol) void protocol.detach().catch(() => {});
    });
    return cleanupPromise;
  };
  const cleanups = nativeAttemptCleanups.get(browser) ?? new Set<() => Promise<void>>();
  cleanups.add(cleanup);
  nativeAttemptCleanups.set(browser, cleanups);
  pagePromise = (async () => {
    protocol = await browser.newBrowserCDPSession();
    const page = await context.newPage();
    trackPage(page);
    const tabProtocol = await context.newCDPSession(page);
    try {
      const { targetInfo } = await tabProtocol.send('Target.getTargetInfo');
      ownedTargets.add(targetInfo.targetId);
    } finally {
      void tabProtocol.detach().catch(() => {});
    }
    if (cleanupRequested) throw new DeadlineExceededError('native tab created after attempt ended');
    return page;
  })();
  return { page: pagePromise, cleanup };
};
// 한 번의 시도 전체 마감 = 네비게이션 + 로드 후 대기 + 챌린지 대기 + 이 여유(브라우저 기동·쿠키·정리).
let playwrightAttemptSlackMs = 20_000;

type PlaywrightFetchResult = {
  body?: string;
  note: string;
  blocked: boolean;
  deadlineExceeded?: boolean;
};

// 시도 중 관측한 사실. 마감 초과를 어떻게 분류할지의 근거다.
// - sawMarker: 차단 증거(마커를 읽었거나 goto 가 차단 상태코드를 받음). 챌린지 통과나 정상 본문 확보 시 해제.
// - body: 마커 없는 정상 본문을 이미 확보했다면 그 본문. 이후 정리 단계의 마감은 결과를 바꾸지 않는다.
// - deadlineAt: 이 시도의 절대 마감 시각(epoch ms). 진단 수집이 남은 시간을 넘지 않게 하는 근거.
type PlaywrightAttemptProgress = { sawMarker: boolean; body?: string; browser?: Browser; deadlineAt?: number };

const deadlineResult = (
  progress: PlaywrightAttemptProgress,
  note: string
): PlaywrightFetchResult =>
  progress.body !== undefined
    ? { body: progress.body, note: 'playwright ok', blocked: false }
    : { note, blocked: progress.sawMarker, deadlineExceeded: !progress.sawMarker };

type PlaywrightInner = (
  candidateUrl: string,
  userAgent: string,
  config: AppConfig,
  progress: PlaywrightAttemptProgress
) => Promise<PlaywrightFetchResult>;

// 테스트 전용 주입점: Playwright 없이 마감·조기 종료 경로를 검증한다.
let playwrightInner: PlaywrightInner | undefined;
let challengeClock: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {};
export const __testing = {
  setPlaywrightInner(fn: PlaywrightInner | undefined): void {
    playwrightInner = fn;
  },
  /** 챌린지 대기의 sleep/now 주입(실제 30초를 기다리지 않기 위함). */
  setChallengeClock(clock: { sleep?: (ms: number) => Promise<void>; now?: () => number }): void {
    challengeClock = clock;
  },
  setAttemptSlackMs(ms: number): void {
    playwrightAttemptSlackMs = ms;
  },
  /** 가짜 브라우저를 공유 브라우저로 설치한다(실제 Playwright 없이 내부 경로 검증). */
  installBrowser(browser: unknown, config: AppConfig): void {
    sharedBrowser = browser as Browser;
    sharedBrowserConfig = getBrowserConfigKey(config);
    sharedBrowserCreatedAt = Date.now();
  },
  resetBrowser(): void {
    discardSharedBrowser();
  },
};

/**
 * 시도 전체가 유한 시간 안에 끝나도록 감싼다. 마감을 넘기면 브라우저가 멈춘 것으로 보고
 * 공유 브라우저와 세션을 버린 뒤 돌려준다. 차단 마커를 읽은 뒤의 마감이면 blocked(차단 증거),
 * 마커를 한 번도 못 봤으면 blocked 가 아닌 기술적 실패(deadlineExceeded) — 브라우저가 죽은 장애를
 * "기다리면 풀리는 anti-bot 차단"으로 오분류하면 쿨다운만 늘고 readiness/알람이 놓친다(리더 Lease 는 폴 루프가 멈춰도
 * 계속 갱신되므로, 여기서 끝내지 못하면 아무도 승계하지 못한다).
 */
const fetchCandidateByPlaywright = async (
  candidateUrl: string,
  userAgent: string,
  config: AppConfig
): Promise<PlaywrightFetchResult> => {
  const budgetMs =
    config.playwrightNavigationTimeoutMs +
    Math.max(0, config.playwrightWaitAfterLoadMs ?? 0) +
    Math.max(0, config.playwrightChallengeWaitMs ?? 0) +
    playwrightAttemptSlackMs;
  const progress: PlaywrightAttemptProgress = { sawMarker: false, deadlineAt: Date.now() + budgetMs };
  try {
    return await raceWithDeadline(
      (playwrightInner ?? fetchCandidateByPlaywrightUnbounded)(candidateUrl, userAgent, config, progress),
      budgetMs,
      'playwright attempt'
    );
  } catch (error) {
    if (!(error instanceof DeadlineExceededError)) {
      const message = error instanceof Error ? error.message : '알 수 없는 오류';
      return { note: `playwright request error: ${message}`, blocked: false };
    }
    discardSharedBrowser(progress.browser);
    logger.warn('playwright attempt exceeded deadline; browser discarded', {
      event: 'monitor.fetch.deadline',
      url: candidateUrl,
      budgetMs,
      sawMarker: progress.sawMarker,
    });
    return deadlineResult(progress, 'playwright attempt exceeded deadline');
  }
};

type BoardPageCheck = 'board' | 'not_board' | 'rejected';

/**
 * 한 본문에 대한 통과 판정. rejected 는 차단 페이지를 벗어난 것은 확인했지만 HTML 상한에 걸려 게시판인지
 * 확인하지 못한 것으로, body 는 일반 경로(fetchFromBoardSource)에서 거부된다. pending 은 통과 아님.
 */
type ChallengeVerdict = { kind: 'board' | 'rejected'; body: string } | { kind: 'pending' };

const checkBoardPage = (body: string, url: string, config: AppConfig): BoardPageCheck => {
  try {
    return extractWithFallback(loadBoundedHtml(body), url, config).length > 0 ? 'board' : 'not_board';
  } catch (error) {
    return error instanceof HtmlRejectedError ? 'rejected' : 'not_board';
  }
};

const DIAGNOSTICS_MAX_REQUESTS = 60;
const DIAGNOSTICS_MAX_SCRIPTS = 30;
const DIAGNOSTICS_MAX_ITEMS = 10;
const DIAGNOSTICS_MAX_INPUTS = 20;
const DIAGNOSTICS_TITLE_LENGTH = 200;
// 진단 파싱 전에 본문을 먼저 자른다(거대한 본문으로 CPU 를 쓰지 않게).
const DIAGNOSTICS_MAX_PARSE_CHARS = 200_000;
// 남은 시간이 이보다 적으면 비동기 수집(쿠키)을 건너뛰고 확보한 값만 남긴다.
const DIAGNOSTICS_MIN_ASYNC_BUDGET_MS = 500;

// 진단 로그에 남는 URL 은 전부 이 헬퍼를 거친다: 쿼리스트링·fragment 를 버리고 origin+pathname 만 남긴다.
const safeUrl = (value: string, base?: string): string => {
  try {
    const parsed = new URL(value, base);
    const head = parsed.origin === 'null' ? `${parsed.protocol}[omitted]` : `${parsed.origin}${parsed.pathname}`;
    return head.slice(0, 200);
  } catch {
    return '[unparseable]';
  }
};

type ObservedRequest = {
  method: string;
  type: string;
  url: string;
  status?: number;
  failure?: string;
  abortedByMonitor: boolean;
};

// 확인 페이지 진단용 관측 기록. 어떤 수집도 요청 결과에 영향을 주지 않는다.
type AttemptObservation = {
  /** true 가 되면 라우트 핸들러가 image/media/font 도 통과시킨다(차단·확인 페이지 감지 시). */
  resourcesUnblocked: boolean;
  /** 진단용: 메인 프레임 navigation 응답 중 가장 마지막 것의 상태코드. 차단 판정에는 쓰지 않는다. */
  lastMainStatus?: number;
  /** 리소스 차단 해제 전에 모니터가 abort 한 요청 수(requests 는 60건 상한이라 따로 센다). */
  abortedBeforeUnblock: number;
  requests: ObservedRequest[];
};

const buildChallengeDiagnostics = async (
  html: string,
  context: { cookies(): Promise<Array<{ name: string; domain: string }>> },
  observation: AttemptObservation,
  userAgent: string,
  candidateUrl: string,
  finalUrl: string,
  endAt: number
): Promise<Record<string, unknown>> => {
  const base = finalUrl || candidateUrl;
  const scripts: string[] = [];
  let inlineScripts = 0;
  let inlineScriptsLength = 0;
  let title = '';
  let metaRefresh = false;
  const forms: Array<{ action: string; inputs: Array<{ name: string; type: string }> }> = [];
  const iframes: string[] = [];
  // 남은 시간이 없으면 파싱도 건너뛰고 상태·요청 요약만 남긴다.
  const hasTime = (): boolean => endAt - Date.now() >= DIAGNOSTICS_MIN_ASYNC_BUDGET_MS;
  const parsed = hasTime();
  try {
    if (!parsed) {
      throw new Error('no time left to parse');
    }
    const $ = loadBoundedHtml(html.slice(0, DIAGNOSTICS_MAX_PARSE_CHARS));
    title = $('title').first().text().replace(/\s+/g, ' ').trim().slice(0, DIAGNOSTICS_TITLE_LENGTH);
    metaRefresh = $('meta')
      .toArray()
      .some((element) => ($(element).attr('http-equiv') ?? '').toLowerCase() === 'refresh');
    $('script').each((_, element) => {
      const src = $(element).attr('src');
      if (src) {
        if (scripts.length < DIAGNOSTICS_MAX_SCRIPTS) {
          scripts.push(safeUrl(src, base));
        }
      } else {
        inlineScripts += 1;
        inlineScriptsLength += $(element).text().length;
      }
    });
    $('form').each((_, element) => {
      if (forms.length >= DIAGNOSTICS_MAX_ITEMS) {
        return;
      }
      const inputs: Array<{ name: string; type: string }> = [];
      $(element)
        .find('input')
        .each((__, input) => {
          if (inputs.length < DIAGNOSTICS_MAX_INPUTS) {
            inputs.push({ name: ($(input).attr('name') ?? '').slice(0, 100), type: ($(input).attr('type') ?? 'text').slice(0, 30) });
          }
        });
      forms.push({ action: safeUrl($(element).attr('action') ?? '', base), inputs });
    });
    $('iframe').each((_, element) => {
      const src = $(element).attr('src');
      if (src && iframes.length < DIAGNOSTICS_MAX_ITEMS) {
        iframes.push(safeUrl(src, base));
      }
    });
  } catch {
    // 파싱 실패는 무시
  }
  let cookies: Array<{ name: string; domain: string }> | undefined;
  // 동기 파싱이 끝난 뒤의 실제 잔여 시간으로 다시 판단한다.
  const cookieBudgetMs = endAt - Date.now();
  if (cookieBudgetMs >= DIAGNOSTICS_MIN_ASYNC_BUDGET_MS) {
    try {
      const all = await raceWithDeadline(
        context.cookies(),
        Math.min(PLAYWRIGHT_CLEANUP_TIMEOUT_MS, cookieBudgetMs),
        'context.cookies'
      );
      cookies = all.map((cookie) => ({ name: cookie.name, domain: cookie.domain }));
    } catch {
      // 쿠키 수집 실패는 무시
    }
  }
  return {
    url: safeUrl(candidateUrl),
    finalUrl: finalUrl ? safeUrl(finalUrl) : '',
    mainStatus: observation.lastMainStatus,
    userAgent,
    title,
    metaRefresh,
    forms,
    iframes,
    scripts: { external: scripts, inlineCount: inlineScripts, inlineTotalLength: inlineScriptsLength },
    abortedBeforeUnblock: observation.abortedBeforeUnblock,
    ...(parsed ? {} : { parseSkipped: true }),
    requests: observation.requests,
    // 쿠키는 이름과 도메인만 — 값은 절대 남기지 않는다. 남은 시간이 없어 건너뛰면 필드가 없다.
    ...(cookies === undefined ? { cookiesSkipped: true } : { cookies }),
  };
};

const fetchCandidateByPlaywrightUnbounded: PlaywrightInner = async (
  candidateUrl,
  userAgent,
  config,
  progress
): Promise<PlaywrightFetchResult> => {
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let nativeAttempt: ReturnType<typeof createNativeAttempt> | undefined;
  const nativeBrowser = Boolean(config.playwrightCdpEndpoint);
  // 기존 설정 이름을 유지한다. true이면 쿠키뿐 아니라 컨텍스트의 저장소·캐시도 재사용한다.
  // CDP의 기본 프로필은 외부 브라우저 소유이며 항상 유지한다.
  const persistSession = nativeBrowser || config.playwrightPersistCookies !== false;

  try {
    const mobile = !nativeBrowser && config.playwrightMobile !== false;
    // Chromium과 맞는 Android 프리셋의 UA·화면·배율·터치 설정을 함께 적용한다.
    const device = mobile ? (await import('playwright-core')).devices['Pixel 7'] : undefined;
    const browser = await getSharedBrowser(config);
    progress.browser = browser;
    // 시스템 Chromium은 Playwright 프리셋과 버전이 다를 수 있다.
    userAgent = device
      ? device.userAgent.replace(/Chrome\/[\d.]+/, `Chrome/${browser.version()}`)
      : userAgent;
    const sessionKey = JSON.stringify({ mobile, userAgent });
    if (nativeBrowser) {
      context = browser.contexts()[0];
      if (!context) {
        throw new Error('CDP browser has no default context');
      }
    } else {
      context = persistSession ? browserContexts.get(sessionKey) : undefined;
    }
    if (!context) {
      context = await browser.newContext({
        viewport: { width: 1366, height: 768 },
        ...device,
        userAgent,
        locale: 'ko-KR',
        timezoneId: 'Asia/Seoul',
        extraHTTPHeaders: {
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.5',
        },
      });
      if (sharedBrowser !== browser) {
        throw new DeadlineExceededError('browser replaced during context creation');
      }
      if (persistSession) {
        const createdContext = context;
        createdContext.on('close', () => {
          // 원격 브라우저에서 컨텍스트만 닫힌 경우에도 다음 요청은 새 세션으로 시작한다.
          if (browserContexts.get(sessionKey) === createdContext) {
            browserContexts.delete(sessionKey);
          }
        });
        browserContexts.set(sessionKey, context);
      }
    }

    // 기본은 브라우저의 리소스 로딩·캐시를 그대로 쓴다. 절약 모드를 명시한 경우에만 라우팅한다.
    const observation: AttemptObservation = {
      resourcesUnblocked: config.playwrightBlockResources !== true,
      abortedBeforeUnblock: 0,
      requests: [],
    };
    const entries = new WeakMap<object, ObservedRequest>();
    const observe = (request: { method(): string; resourceType(): string; url(): string }): ObservedRequest | undefined => {
      try {
        const known = entries.get(request);
        if (known) {
          return known;
        }
        if (observation.requests.length >= DIAGNOSTICS_MAX_REQUESTS) {
          return undefined;
        }
        const entry: ObservedRequest = {
          method: request.method(),
          type: request.resourceType(),
          url: safeUrl(request.url()).slice(0, 160),
          abortedByMonitor: false,
        };
        entries.set(request, entry);
        observation.requests.push(entry);
        return entry;
      } catch {
        return undefined;
      }
    };

    if (nativeBrowser) {
      nativeAttempt = createNativeAttempt(browser, context);
      page = await nativeAttempt.page;
      userAgent = await raceWithDeadline(
        page.evaluate(() => navigator.userAgent),
        PLAYWRIGHT_CLEANUP_TIMEOUT_MS,
        'native user agent'
      );
    } else {
      page = await context.newPage();
    }
    if (config.playwrightBlockResources === true) {
      await page.route('**/*', (route) => {
        const request = route.request();
        const type = request.resourceType();
        if (!observation.resourcesUnblocked && (type === 'image' || type === 'media' || type === 'font')) {
          const entry = observe(request);
          if (entry) {
            entry.abortedByMonitor = true;
          }
          observation.abortedBeforeUnblock += 1;
          return route.abort();
        }

        observe(request);
        return route.continue();
      });
    }

    const mainFrame = page.mainFrame();
    try {
      page.on('request', observe);
      page.on('response', (res) => {
        try {
          const entry = observe(res.request());
          if (entry) {
            entry.status = res.status();
          }
          if (res.request().isNavigationRequest() && res.request().frame() === mainFrame) {
            observation.lastMainStatus = res.status();
            if (BLOCK_STATUSES.has(res.status())) {
              observation.resourcesUnblocked = true;
            }
          }
        } catch {
          // 관측 실패는 무시
        }
      });
      page.on('requestfailed', (req) => {
        const entry = observe(req);
        if (entry) {
          entry.failure = req.failure()?.errorText ?? 'requestfailed';
        }
      });
    } catch {
      // 이벤트 구독 실패는 무시
    }
    const response = await page.goto(candidateUrl, {
      waitUntil: 'domcontentloaded',
      timeout: config.playwrightNavigationTimeoutMs,
    });
    // 차단 상태코드(403/429/430)는 본문과 별개의 차단 증거다. 운영에서는 마커 없는 본문
    // (예: {"error":-1,"message":"보안 시스템에 의해 접속이 일시 차단되었습니다"}, 빈 본문,
    // Too Many Requests)으로도 오므로 마커 부재를 "정상"으로 해석하면 안 된다.
    let statusMarker: string | undefined;
    if (response && BLOCK_STATUSES.has(response.status())) {
      statusMarker = `http_status_${response.status()}`;
      progress.sawMarker = true;
      observation.resourcesUnblocked = true;
    }
    if (response && observation.lastMainStatus === undefined) {
      observation.lastMainStatus = response.status();
    }

    if (config.playwrightWaitAfterLoadMs > 0) {
      await page.waitForTimeout(config.playwrightWaitAfterLoadMs);
    }

    // 차단 상태코드를 받은 시도는 첫 읽기가 페이지 전환 중 예외를 던져도 삼키고(본문 미확보 상태로)
    // 대기 루프로 들어간다 — 전환은 대기형 중간 페이지의 정상 진행이다. 마감 초과는 삼키지 않는다.
    // 정상 상태코드의 첫 읽기 예외는 기존대로 전파한다.
    let body = '';
    try {
      body = await raceWithDeadline(page.content(), config.playwrightNavigationTimeoutMs, 'page.content');
    } catch (error) {
      if (statusMarker === undefined || error instanceof DeadlineExceededError) {
        throw error;
      }
    }

    let marker = findBlockMarker(body);
    if (marker !== undefined) {
      progress.sawMarker = true;
      observation.resourcesUnblocked = true;
    }
    const challengeWaitMs = config.playwrightChallengeWaitMs ?? 0;
    // 통과 판정: 마커가 없어야 하고, 차단 상태코드로 시작한 시도는 게시판 본문까지 요구한다.
    // (상태코드가 정상이었던 시도는 기존대로 마커 소멸만으로 통과 — 마커가 있던 200 페이지가
    // 게시판이 아닌 곳으로 넘어가도 곧바로 파싱 0건 실패로 이어져 안전 측이므로 기준을 늘리지 않았다.)
    // 상한에 걸린 본문은 그 문서가 2xx 였는지 알아야 한다. 따로 관측한 lastMainStatus 는 본문보다 새 문서의
    // 것일 수 있어, 본문과 상태코드를 evaluate 한 번으로 같은 문서에서 읽는다. 읽지 못하면 차단 증거를 유지한다.
    const judge = async (candidate: string, timeoutMs: number): Promise<ChallengeVerdict> => {
      if (findBlockMarker(candidate) !== undefined) {
        return { kind: 'pending' };
      }
      if (statusMarker === undefined) {
        return { kind: 'board', body: candidate };
      }
      const check = checkBoardPage(candidate, candidateUrl, config);
      if (check !== 'rejected') {
        return check === 'board' ? { kind: 'board', body: candidate } : { kind: 'pending' };
      }
      try {
        const snapshot = await raceWithDeadline(
          page!.evaluate(() => ({
            html: document.documentElement.outerHTML,
            status: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)
              ?.responseStatus ?? 0,
          })),
          timeoutMs,
          'document snapshot'
        );
        if (snapshot.status < 200 || snapshot.status >= 300 || findBlockMarker(snapshot.html) !== undefined) {
          return { kind: 'pending' };
        }
        const current = checkBoardPage(snapshot.html, candidateUrl, config);
        return current === 'not_board' ? { kind: 'pending' } : { kind: current, body: snapshot.html };
      } catch (error) {
        // 문서 전환 중 예외는 다음 읽기에 맡기고, 응답 없는 브라우저는 page.content() 와 같게 마감 초과로 다룬다.
        if (error instanceof DeadlineExceededError) {
          throw error;
        }
        return { kind: 'pending' };
      }
    };
    // 판정은 본문마다 한 번만 한다. verdict 는 마지막으로 판정한 본문의 것이고 이후 다시 판정하지 않는다.
    let verdict = await judge(body, config.playwrightNavigationTimeoutMs);
    const isCleared = async (candidate: string, remainingMs: number): Promise<boolean> => {
      verdict = await judge(candidate, Math.min(remainingMs, config.playwrightNavigationTimeoutMs));
      return verdict.kind !== 'pending';
    };
    // 대기 진입 조건은 "마커가 보임"이 아니라 "통과가 아직 확인되지 않음"이다. 430 대기형 중간
    // 페이지는 JS 로 스스로 새로고침하는 중이라 content() 를 읽는 시점에 마커가 이미 없을 수 있다.
    const enteredWait = verdict.kind === 'pending' && challengeWaitMs > 0;
    if (enteredWait) {
      const detectedMarker = marker ?? statusMarker ?? 'unknown';
      const { title, snippet } = extractChallengeSnippet(body);
      const waited = await waitForChallengeToClear(page, body, { maxWaitMs: challengeWaitMs, isCleared, ...challengeClock });
      body = waited.body;
      marker = findBlockMarker(body);
      // 상한에 걸린 전환은 게시판을 확인한 것이 아니므로 passed 로 세지 않는다.
      const outcome = verdict.kind === 'rejected' ? 'rejected' : waited.outcome;
      metrics.inc('hotdeal_challenge_total', { outcome });
      logger.warn('anti-bot challenge encountered', {
        event: 'monitor.fetch.challenge',
        url: candidateUrl,
        marker: detectedMarker,
        outcome,
        waitedMs: waited.waitedMs,
        resourcesUnblocked: observation.resourcesUnblocked,
        title,
        snippet,
      });
      if (waited.outcome === 'timeout') {
        // 다음 차단 때 확인 페이지가 무엇을 요구하는지 보려는 진단. 실패·지연이 결과를 바꾸지 않게 상한을 둔다.
        try {
          let finalUrl = '';
          try {
            finalUrl = page.url();
          } catch {
            // 무시
          }
          // 수집 종료 시각: 시도 절대 마감에서 뒤따르는 context.close 몫을 뺀 시각.
          const endAt = (progress.deadlineAt ?? Infinity) - PLAYWRIGHT_CLEANUP_TIMEOUT_MS;
          const diagnostics = await buildChallengeDiagnostics(
            body, context, observation, userAgent, candidateUrl, finalUrl, endAt
          );
          logger.warn('anti-bot challenge diagnostics', { event: 'monitor.fetch.challenge.diagnostics', ...diagnostics });
        } catch {
          // 진단 수집 실패는 요청 결과에 영향 없음
        }
      }
    }

    // 증거 해제 기준(judge): 마커가 없어야 하고, 차단 상태코드를 받았던 시도라면 추가로 본문이 실제 게시판
    // 페이지로 파싱되거나(게시글 1건 이상), 상한에 걸리되 그 문서가 2xx 여야 한다. 상태코드가 정상이었던
    // 시도는 마커 부재만으로 정상이다. 그 밖에는 본문 내용과 무관하게 blocked.
    const cleared = verdict.kind !== 'pending';
    if (verdict.kind !== 'pending') {
      body = verdict.body;
      progress.sawMarker = false;
      progress.body = body;
    }
    const blockedBy = cleared ? undefined : (marker ?? statusMarker);

    if (blockedBy !== undefined) {
      logger.warn('anti-bot block detected', {
        event: 'monitor.fetch.blocked',
        url: candidateUrl,
        marker: blockedBy,
        // 종료 사유 구분: 대기에 들어가 timeout 났는지, 대기 기능이 꺼져(0) 들어가지 못했는지
        reason: enteredWait ? 'challenge_wait_timeout' : 'wait_not_entered',
      });
      return {
        note: 'playwright blocked by anti-bot page',
        blocked: true,
      };
    }

    return {
      body,
      note: 'playwright ok',
      blocked: false,
    };
  } catch (error) {
    if (error instanceof DeadlineExceededError) {
      discardSharedBrowser(progress.browser);
      logger.warn('playwright call exceeded deadline; browser discarded', {
        event: 'monitor.fetch.deadline',
        url: candidateUrl,
        sawMarker: progress.sawMarker,
      });
      return deadlineResult(progress, `playwright ${error.message}`);
    }
    const message = error instanceof Error ? error.message : '알 수 없는 오류';
    // 차단 증거(마커/차단 상태코드)를 이미 얻었는데 정상 본문을 못 얻은 채 난 예외는 차단으로 본다.
    if (progress.sawMarker && progress.body === undefined) {
      return { note: `playwright request error after block evidence: ${message}`, blocked: true };
    }
    return {
      note: `playwright request error: ${message}`,
      blocked: false,
    };
  } finally {
    if (context) {
      try {
        if (nativeAttempt) {
          await nativeAttempt.cleanup();
        } else if (!persistSession) {
          await raceWithDeadline(context.close(), PLAYWRIGHT_CLEANUP_TIMEOUT_MS, 'context.close');
        } else if (page) {
          // 모니터 전용 컨텍스트의 탭만 정리하고 세션은 유지한다.
          await raceWithDeadline(
            Promise.all(context.pages().map((tab) => tab.close())),
            PLAYWRIGHT_CLEANUP_TIMEOUT_MS,
            'pages.close'
          );
        }
      } catch {
        // 탭/컨텍스트 정리 실패 시 누수를 막으려 해당 브라우저를 버린다.
        discardSharedBrowser(progress.browser);
      }
    }
  }
};

const fetchCandidateBody = async (
  candidateUrl: string,
  referer: string,
  userAgent: string,
  config: AppConfig
): Promise<CandidateFetchResult> => {
  const notes: string[] = [];

  if (config.crawlMode === 'http') {
    const http = await fetchCandidateByHttp(candidateUrl, referer, userAgent, config.requestTimeoutMs);
    notes.push(http.note);
    return {
      body: http.body,
      notes,
      blocked: http.blocked,
    };
  }

  if (config.crawlMode === 'playwright') {
    const playwright = await fetchCandidateByPlaywright(candidateUrl, userAgent, config);
    notes.push(playwright.note);
    return {
      body: playwright.body,
      notes,
      blocked: playwright.blocked,
      deadlineExceeded: playwright.deadlineExceeded,
    };
  }

  const playwright = await fetchCandidateByPlaywright(candidateUrl, userAgent, config);
  notes.push(playwright.note);
  // 브라우저가 멈춘 마감 초과는 HTTP fallback 도 시도하지 않고 바로 끝낸다(요청 증가 방지).
  if (playwright.deadlineExceeded) {
    return { notes, blocked: false, deadlineExceeded: true };
  }
  if (playwright.blocked && config.abortOnBlock) {
    return { notes, blocked: true };
  }
  if (playwright.body) {
    return {
      body: playwright.body,
      notes,
      blocked: playwright.blocked,
    };
  }

  const http = await fetchCandidateByHttp(candidateUrl, referer, userAgent, config.requestTimeoutMs);
  notes.push(http.note);
  if (!http.body) {
    return {
      notes,
      blocked: playwright.blocked || http.blocked,
    };
  }

  return {
    body: http.body,
    notes,
    blocked: playwright.blocked || http.blocked,
  };
};

type DomNode = ReturnType<DomQuery>;

const getPublishedDate = ($node: DomNode, now: Date): string | undefined => {
  const candidates: string[] = [];

  const push = (value: string | undefined): void => {
    const normalized = value?.trim();
    if (normalized) {
      candidates.push(normalized);
    }
  };

  push($node.attr('datetime'));
  push($node.attr('data-time'));
  push($node.attr('data-timestamp'));
  push($node.attr('data-date'));
  push($node.attr('title'));
  push($node.find('time').first().attr('datetime'));
  push($node.find('time').first().text());

  let current: DomNode = $node;
  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
    const parent = current.parent();
    if (parent.length === 0) {
      break;
    }

    push(parent.attr('datetime'));
    push(parent.attr('data-time'));
    push(parent.attr('data-timestamp'));
    push(parent.attr('data-date'));
    push(parent.attr('title'));
    push(parent.text());
    current = parent;
  }

  push($node.text());

  const tokenizedCandidates: string[] = [];
  for (const candidate of candidates) {
    const parts = candidate
      .split(/[\t\n\r]+/)
      .flatMap((part) => part.split(/,|\(|\)/g))
      .map((part) => part.trim())
      .filter(Boolean);

    tokenizedCandidates.push(...parts);
  }

  const uniqueCandidates = [...new Set(tokenizedCandidates)];

  for (const candidate of uniqueCandidates) {
    const parsed = parseDateToken(candidate, now);
    if (parsed) {
      return parsed;
    }
  }

  return undefined;
};

const extractFromCandidates = (doc: DomQuery, baseUrl: string, config: AppConfig): HotdealPost[] => {
  const result: HotdealPost[] = [];
  const used = new Map<string, number>();
  const now = new Date();

  const addPost = (title: string, url: string, publishedAt?: string): void => {
    const cleanTitle = title.trim();
    if (!cleanTitle || cleanTitle.length < 2) {
      return;
    }

    const normalized = normalizePostLink(normalizeUrl(baseUrl, url).split('#')[0]);
    const stableId = normalizePostId(normalized);
    if (!normalized || !isLikelyPostUrl(normalized)) {
      return;
    }

    if (!isValidPostId(stableId)) {
      // 게시글이 아닌 링크(메뉴·카테고리 탭)마다 한 줄씩 나와 페이지당 수백 줄이 된다. 평소에는 debug 로만 남긴다.
      logger.debug('rejected parsed item without a resolvable post id', {
        event: 'monitor.parse.rejected',
        reason: 'unresolved_post_id',
        title: cleanTitle,
        link: normalized,
      });
      return;
    }

    const existingIndex = used.get(stableId);
    if (existingIndex !== undefined) {
      if (scoreExtractedTitle(cleanTitle) > scoreExtractedTitle(result[existingIndex]?.title ?? '')) {
        result[existingIndex] = { title: cleanTitle, link: normalized, id: stableId, publishedAt };
      }
      return;
    }

    used.set(stableId, result.length);
    result.push({ title: cleanTitle, link: normalized, id: stableId, publishedAt });
  };

  if (config.postSelector) {
    const postNodes = doc(config.postSelector).toArray();
    for (const node of postNodes) {
      const titleNode = config.titleSelector ? doc(node).find(config.titleSelector).first() : doc(node);
      const linkNode = config.linkSelector
        ? doc(node).find(config.linkSelector).first()
        : doc(titleNode).find('a').first();

      const titleText = titleNode
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      const href = linkNode.attr('href')?.trim();
      if (href) {
        const publishedAt = getPublishedDate(doc(node), now);
        addPost(titleText, href, publishedAt);
      }
    }
  }

  const anchors = doc('a[href]').toArray();
  for (const anchor of anchors) {
    const href = doc(anchor).attr('href');
    if (!href) {
      continue;
    }

    const normalized = normalizeUrl(baseUrl, href);
    if (!isLikelyPostUrl(normalized)) {
      continue;
    }

    const titleText = doc(anchor)
      .text()
      .replace(/\s+/g, ' ')
      .trim();
    const publishedAt = getPublishedDate(doc(anchor), now);
    addPost(titleText, normalized, publishedAt);
  }

  return result;
};

const extractWithFallback = (doc: DomQuery, baseUrl: string, config: AppConfig): HotdealPost[] => {
  const posts = extractFromCandidates(doc, baseUrl, config);
  if (posts.length > 0) {
    return posts;
  }

  if (!config.enableLegacyDomFallbackScrape) {
    return posts;
  }

  const now = new Date();
  const titleHints = ['title', 'subject', 'name', 'subject-link'];
  const fallback: HotdealPost[] = [];
  const used = new Map<string, number>();

  const add = (title: string, link: string, publishedAt?: string): void => {
    const cleanTitle = title.trim().replace(/\s+/g, ' ');
    const normalized = normalizePostLink(normalizeUrl(baseUrl, link).split('#')[0]);
    const stableId = normalizePostId(normalized);
    if (!cleanTitle || !isLikelyPostUrl(normalized)) {
      return;
    }

    if (!isValidPostId(stableId)) {
      // 게시글이 아닌 링크(메뉴·카테고리 탭)마다 한 줄씩 나와 페이지당 수백 줄이 된다. 평소에는 debug 로만 남긴다.
      logger.debug('rejected parsed item without a resolvable post id', {
        event: 'monitor.parse.rejected',
        reason: 'unresolved_post_id',
        title: cleanTitle,
        link: normalized,
      });
      return;
    }

    const existingIndex = used.get(stableId);
    if (existingIndex !== undefined) {
      if (scoreExtractedTitle(cleanTitle) > scoreExtractedTitle(fallback[existingIndex]?.title ?? '')) {
        fallback[existingIndex] = { title: cleanTitle, link: normalized, id: stableId, publishedAt };
      }
      return;
    }

    used.set(stableId, fallback.length);
    fallback.push({ title: cleanTitle, link: normalized, id: stableId, publishedAt });
  };

  doc('*').each((_, element) => {
    const node = doc(element);
    const classes = node.attr('class')?.toLowerCase() || '';
    const hasHint = titleHints.some((token) => classes.includes(token));
    if (!hasHint) {
      return;
    }

    const link = node.find('a[href]').first().attr('href');
    const title = node.text().trim();
    if (!link || !title) {
      return;
    }

    const publishedAt = getPublishedDate(node, now);
    add(title, link, publishedAt);
  });

  return fallback;
};

/**
 * 단일 보드 소스(+ 미러 fallback)에서 게시글을 가져온다.
 * 미러는 원본 URL이 실패했을 때만 시도하는 fallback이다.
 */
const fetchFromBoardSource = async (
  boardUrl: string,
  config: AppConfig,
  seen: Set<string>,
  pacer: RequestPacer
): Promise<{
  posts: HotdealPost[];
  attempts: string[];
  usedMirror: boolean;
  blocked: boolean;
  aborted: boolean;
  /** 브라우저 마감 초과로 중단(차단 아님). */
  technicalAbort?: boolean;
  /** 중복 제거 전에 파싱된 글 수(다른 보드와 겹쳐 새 글이 0이어도 > 0). */
  parsedCount: number;
  /**
   * 미러·대체 후보까지 시도하고도 파싱된 글이 한 건도 없고, 원인이 차단(blocked/aborted)이나
   * 브라우저 마감 중단이 아닌 보드 fetch 실패. 차단·마감은 별도 경로로 집계한다.
   */
  failed: boolean;
}> => {
  const posts: HotdealPost[] = [];
  let parsedCount = 0;
  const attempts: string[] = [];
  const mirrors = dedupeUrls([
    boardUrl,
    ...(config.boardMirrorFallback === false ? [] : deriveBoardMirrors(boardUrl)),
  ]);
  let usedMirror = false;
  let blocked = false;

  for (const activeBoardUrl of mirrors) {
    let consecutiveEmptyPages = 0;
    let boardHasPosts = false;

    for (let page = 1; page <= config.maxPagesPerPoll; page += 1) {
      const urlCandidates = collectUrlCandidates(activeBoardUrl, page, config.ddosCheckCandidate !== false);
      let pageHasPosts = false;

      for (const candidateUrl of urlCandidates) {
        const requestSummary = `${activeBoardUrl}${candidateUrl === activeBoardUrl ? '' : ` -> ${candidateUrl}`}`;

        await paceRequest(pacer, config);
        const fetched = await fetchCandidateBody(candidateUrl, activeBoardUrl, config.userAgent, config);
        if (fetched.blocked) {
          blocked = true;
        }
        for (const note of fetched.notes) {
          attempts.push(`${requestSummary} ${note}`);
        }

        // 브라우저가 마감을 넘겨 멈췄으면(차단 증거 없음) 남은 후보·페이지·미러를 두드리지 않고 중단한다.
        // 시도마다 마감(수십 초~분)을 다 쓰며 요청만 늘리는 것을 막는다 — 분류만 차단 abort 와 다르다.
        if (fetched.deadlineExceeded) {
          return {
            posts, attempts, usedMirror, blocked, aborted: false, technicalAbort: true,
            parsedCount, failed: false,
          };
        }

        // 차단되면 남은 후보·페이지·미러를 더 두드리지 않고 즉시 중단한다.
        if (fetched.blocked && config.abortOnBlock) {
          return { posts, attempts, usedMirror, blocked, aborted: true, parsedCount, failed: false };
        }

        if (!fetched.body) {
          continue;
        }

        let $: DomQuery;
        try {
          $ = loadBoundedHtml(fetched.body);
        } catch (error) {
          if (!(error instanceof HtmlRejectedError)) {
            throw error;
          }
          // 거부한 페이지는 0건 페이지와 같게 다룬다 — 다음 후보·미러·보드는 계속 시도한다.
          const reason = error.message;
          logger.warn('rejected board html before extraction', {
            event: 'monitor.parse.html_rejected',
            reason,
            url: candidateUrl,
          });
          attempts.push(`${requestSummary} rejected html: ${reason}`);
          continue;
        }
        const all = extractWithFallback($, activeBoardUrl, config);
        const newPosts = all.filter((post) => {
          if (seen.has(post.id)) {
            return false;
          }
          seen.add(post.id);
          return true;
        });

        // 파싱은 됐지만 전부 다른 보드와 겹쳐 이미 본 글이면 정상 페이지다 —
        // 다음 후보/미러를 시도하지 않는다. 진짜 실패(본문 없음/0건 파싱)만 넘어간다.
        if (all.length === 0) {
          attempts.push(`${requestSummary} parsed 0 posts`);
          continue;
        }

        parsedCount += all.length;
        pageHasPosts = true;
        boardHasPosts = true;
        posts.push(...newPosts);
        attempts.push(
          newPosts.length === 0
            ? `${requestSummary} parsed ${all.length} posts (all already seen)`
            : `${requestSummary} parsed ${newPosts.length} new posts`
        );
        break;
      }

      if (!pageHasPosts) {
        consecutiveEmptyPages += 1;
      } else {
        consecutiveEmptyPages = 0;
      }

      if (consecutiveEmptyPages >= 2) {
        break;
      }

    }

    // 미러는 fallback — 원본에서 게시글을 찾았으면 미러 시도 불필요
    if (boardHasPosts) {
      usedMirror = activeBoardUrl !== boardUrl;
      break;
    }
  }

  // blocked 인데 abortOnBlock=false 라 중단 없이 끝난 경우도 원인이 차단이므로 fetch 실패로 세지 않는다.
  const failed = parsedCount === 0 && !blocked;
  return { posts, attempts, usedMirror, blocked, aborted: false, parsedCount, failed };
};

// 보드별 결과를 라운드로빈으로 섞는다 — 순차 하드컷(ceil(limit/N))은 뒤에
// 나오는 보드의 실제 수확량을 미리 알 수 없어 앞 보드에 할당한 몫을 되돌려받지
// 못한다(예: 보드1=22, 보드2=8, 보드3=0, limit=30 인데 보드1을 10건으로 잘라
// 12건을 근거 없이 버린 사고). 라운드로빈은 각 보드에서 한 건씩 순서대로
// 가져가다 상한에 닿으면 멈추고, 소진된 보드는 건너뛴다 — 그러면 (a) 모든
// 보드가 최소 대표성을 갖고 (b) 남는 슬롯을 다른 보드가 전부 쓰며 (c) 전체
// 수확량이 상한 이하면 하나도 버리지 않는다.
const roundRobinMerge = (boardPosts: HotdealPost[][], limit: number): HotdealPost[] => {
  const cursors = new Array(boardPosts.length).fill(0);
  const merged: HotdealPost[] = [];

  while (merged.length < limit) {
    let anyTaken = false;

    for (let index = 0; index < boardPosts.length; index += 1) {
      if (merged.length >= limit) {
        break;
      }

      const list = boardPosts[index]!;
      const cursor = cursors[index]!;
      if (cursor >= list.length) {
        continue;
      }

      merged.push(list[cursor]!);
      cursors[index] = cursor + 1;
      anyTaken = true;
    }

    if (!anyTaken) {
      break;
    }
  }

  return merged;
};

export type FetchLatestResult = {
  posts: HotdealPost[];
  /** 안티봇 차단으로 보드 순회가 중단됐는지. true 여도 posts 는 중단 전까지 받은 글(1건 이상)이다. */
  blocked: boolean;
  /**
   * 브라우저 마감 초과(차단 증거 없음)로 보드 순회를 마치지 못했다. posts 는 중단 전까지 받은 글이며
   * 호출부는 처리하되 사이클을 성공으로 세면 안 된다.
   */
  technicalAbort: boolean;
};

export const fetchLatestPosts = async (config: AppConfig): Promise<FetchLatestResult> => {
  const allAttempts: string[] = [];
  const boardPosts: HotdealPost[][] = [];
  const seen = new Set<string>();
  const boardCount = config.boardUrls.length;
  let totalFetched = 0;
  const pacer: RequestPacer = { requestCount: 0 };
  let abortedByBlock = false;
  let abortedByDeadline = false; // 일부 보드만 순회하고 브라우저 마감으로 중단

  // 각 boardUrl은 독립적인 크롤링 소스 — 전부 순회
  for (let index = 0; index < boardCount; index += 1) {
    const boardUrl = config.boardUrls[index]!;
    const boardStartedAt = Date.now();
    const { posts, attempts, usedMirror, blocked, aborted, technicalAbort, parsedCount, failed } = await fetchFromBoardSource(
      boardUrl,
      config,
      seen,
      pacer
    );

    allAttempts.push(...attempts);
    totalFetched += posts.length;
    boardPosts.push(posts);

    logger.info('board fetch completed', {
      event: 'monitor.fetch.board',
      url: boardUrl,
      postCount: posts.length,
      parsedCount,
      durationMs: Date.now() - boardStartedAt,
      usedMirror,
      blocked,
    });

    if (failed) {
      logger.error('board fetch failed: no posts parsed', undefined, {
        event: 'monitor.fetch.board.failed',
        url: boardUrl,
        attempts: attempts.slice(-6),
        durationMs: Date.now() - boardStartedAt,
      });
      metrics.inc('hotdeal_board_fetch_failed_total');
    }

    if (technicalAbort) {
      logger.warn('fetch aborted due to browser deadline', {
        event: 'monitor.fetch.technicalAbort',
        url: boardUrl,
        requestCount: pacer.requestCount,
        collectedBeforeAbort: totalFetched,
      });
      abortedByDeadline = true;
      break;
    }

    if (aborted) {
      logger.warn('fetch aborted due to anti-bot block', {
        event: 'monitor.fetch.aborted',
        url: boardUrl,
        requestCount: pacer.requestCount,
        collectedBeforeAbort: totalFetched,
      });
      abortedByBlock = true;
      break;
    }
  }

  // 차단으로 중단됐어도 이미 받은 글이 있으면 버리지 않는다(부분 성공).
  if (abortedByBlock && totalFetched === 0) {
    const summary = allAttempts.slice(-6).join(' | ');
    throw new AntiBotBlockedError(
      `Anti-bot block detected; aborted after ${pacer.requestCount} requests. Attempts: ${summary}`
    );
  }

  if (abortedByDeadline && totalFetched === 0) {
    const summary = allAttempts.slice(-6).join(' | ');
    throw new Error(`Browser deadline exceeded; aborted without block evidence. Attempts: ${summary}`);
  }

  if (totalFetched === 0) {
    const summary = allAttempts.slice(-6).join(' | ');
    throw new Error(`No valid board content found. Attempts: ${summary}`);
  }

  const merged = roundRobinMerge(boardPosts, Math.max(0, config.maxItemsPerPoll));
  const titled = merged.filter((item) => item.title.length > 0);

  if (totalFetched > titled.length) {
    logger.warn('collected posts truncated to configured limit', {
      event: 'monitor.fetch.truncated',
      collected: totalFetched,
      limit: config.maxItemsPerPoll,
      dropped: totalFetched - titled.length,
    });
  }

  return { posts: titled, blocked: abortedByBlock, technicalAbort: abortedByDeadline };
};

export const findMatchingPosts = (posts: HotdealPost[], keywords: string[]): HotdealPost[] => {
  if (keywords.length === 0) {
    return posts;
  }

  return posts.filter((post) => {
    return keywords.some((keyword) => keywordMatchesTitle(post.title, keyword));
  });
};
