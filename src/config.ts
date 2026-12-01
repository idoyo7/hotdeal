import { config as loadEnv } from 'dotenv';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// 1. .env (기본)
loadEnv();

// 2. config/*.env 파일 (KEY=VALUE 형식, 비밀값 등)
try {
  const configDir = join(process.cwd(), 'config');
  for (const file of readdirSync(configDir).filter((f) => f.endsWith('.env'))) {
    loadEnv({ path: join(configDir, file) });
  }
} catch {
  // config/ 디렉토리 없으면 skip
}

// 3. config/ 단일값 파일 (레거시: telegram, chatid, slack 등)
const loadConfigFile = (fileName: string, envKey: string): void => {
  if (process.env[envKey]) return;
  try {
    const value = readFileSync(join(process.cwd(), 'config', fileName), 'utf8').trim();
    if (value) process.env[envKey] = value;
  } catch {
    // 파일 없으면 skip
  }
};

loadConfigFile('telegram', 'TELEGRAM_BOT_TOKEN');
loadConfigFile('chatid', 'TELEGRAM_CHAT_ID');
loadConfigFile('slack', 'SLACK_WEBHOOK_URL');

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type NotifierTarget = 'slack' | 'telegram' | 'discord';

export type TelegramMentionRule = {
  keyword: string;
  targets: string[];
};

export type NotifierConfig = {
  slackWebhookUrl?: string;
  slackBotToken?: string;
  slackChannel?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  discordWebhookUrl?: string;
  targets?: NotifierTarget[];
  dryRun?: boolean;
  telegramMentionRules: TelegramMentionRule[];
};

export type StateBackend = 'memory' | 'file' | 'redis' | 'dynamodb';

export type MonitoringConfig = {
  boardUrl: string;
  boardUrls: string[];
  crawlMode: 'http' | 'playwright' | 'auto';
  requestIntervalMs: number;
  requestTimeoutMs: number;
  requestDelayMs: number;
  requestDelayJitterMs: number;
  requestIntervalJitterMs: number;
  abortOnBlock: boolean;
  blockCooldownBaseMs: number;
  blockCooldownMaxMs: number;
  boardMirrorFallback: boolean;
  ddosCheckCandidate: boolean;
  maxPagesPerPoll: number;
  maxItemsPerPoll: number;
  startupMaxPagesPerPoll: number;
  startupMaxItemsPerPoll: number;
  seenStateFile: string;
  useFileState: boolean;
  useRedisState: boolean;
  redisUrl?: string;
  redisKeyPrefix: string;
  redisTtlSeconds: number;
  stateBackend: StateBackend;
  dynamoTableName: string;
  dynamoTtlSeconds: number;
  dynamoRegion?: string;
  leaderElectionEnabled: boolean;
  leaderElectionLeaseName: string;
  leaderElectionNamespace: string;
  leaderElectionIdentity: string;
  leaderElectionLeaseDurationSeconds: number;
  leaderElectionRenewIntervalMs: number;
  logLevel: LogLevel;
  keywords: string[];
  pollOnce: boolean;
  userAgent: string;
  playwrightWsEndpoint?: string;
  playwrightCdpEndpoint?: string;
  playwrightExecutablePath?: string;
  playwrightHeadless: boolean;
  playwrightMobile: boolean;
  playwrightNavigationTimeoutMs: number;
  playwrightWaitAfterLoadMs: number;
  playwrightChallengeWaitMs: number;
  playwrightPersistCookies: boolean;
  playwrightBlockResources: boolean;
  metricsPort: number;
  postSelector?: string;
  linkSelector?: string;
  titleSelector?: string;
  enableLegacyDomFallbackScrape: boolean;
  networkAutoSelectFamily: boolean;
  deliveryMaxAttempts: number;
  deliveryRetryBaseMs: number;
};

const getEnv = (key: string): string | undefined => {
  const value = process.env[key];
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const toBoolean = (value: string | undefined, fallback = false): boolean => {
  if (value === undefined) {
    return fallback;
  }
  return value.trim().toLowerCase() === 'true';
};

const toInt = (value: string | undefined, fallback: number): number => {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const toCrawlMode = (value: string | undefined): 'http' | 'playwright' | 'auto' => {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'playwright' || normalized === 'auto' || normalized === 'http') {
    return normalized;
  }

  return 'playwright';
};

const toLogLevel = (value: string | undefined): LogLevel => {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'debug' || normalized === 'info' || normalized === 'warn' || normalized === 'error') {
    return normalized;
  }

  return 'info';
};

const splitKeywords = (value: string | undefined): string[] => {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .map((item) => item.toLowerCase())
    .filter(Boolean);
};

const splitList = (value: string | undefined): string[] => {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
};

const toNotifierTargets = (value: string | undefined): NotifierTarget[] => {
  const parsed = splitList(value).map((item) => item.toLowerCase());
  const seen = new Set<NotifierTarget>();
  const result: NotifierTarget[] = [];

  for (const item of parsed) {
    if (item !== 'slack' && item !== 'telegram' && item !== 'discord') {
      continue;
    }

    const target = item as NotifierTarget;
    if (seen.has(target)) {
      continue;
    }

    seen.add(target);
    result.push(target);
  }

  return result;
};

const TELEGRAM_USERNAME_RE = /^@[A-Za-z0-9_]{5,32}$/;
const TELEGRAM_USER_ID_RE = /^\d+$/;

const parseTelegramMentionRules = (value: string | undefined): TelegramMentionRule[] => {
  const rules: TelegramMentionRule[] = [];
  if (!value) {
    return rules;
  }

  for (const rawRule of value.split(',')) {
    const trimmedRule = rawRule.trim();
    if (!trimmedRule) {
      continue;
    }

    const separatorIndex = trimmedRule.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const keyword = trimmedRule.slice(0, separatorIndex).trim();
    const targetsRaw = trimmedRule.slice(separatorIndex + 1).trim();
    if (!keyword || !targetsRaw) {
      continue;
    }

    const targets = targetsRaw
      .split('|')
      .map((target) => target.trim())
      .filter((target) => TELEGRAM_USERNAME_RE.test(target) || TELEGRAM_USER_ID_RE.test(target));

    if (targets.length === 0) {
      continue;
    }

    rules.push({ keyword, targets });
  }

  return rules;
};

const dedupeUrls = (items: string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
};

export const getConfig = () => {
  const boardUrl =
    getEnv('FMKOREA_BOARD_URL') || 'https://m.fmkorea.com/hotdeal';
  const fallbackBoardUrls = splitList(getEnv('FMKOREA_BOARD_URLS'));
  const boardUrls = dedupeUrls([boardUrl, ...fallbackBoardUrls]);

  const requestIntervalMs = toInt(getEnv('REQUEST_INTERVAL_MS'), 3 * 60 * 1000);
  const requestTimeoutMs = toInt(getEnv('REQUEST_TIMEOUT_MS'), 20_000);
  const requestDelayMs = toInt(getEnv('REQUEST_DELAY_MS'), 1500);
  const requestDelayJitterMs = toInt(getEnv('REQUEST_DELAY_JITTER_MS'), 1000);
  const requestIntervalJitterMs = toInt(getEnv('REQUEST_INTERVAL_JITTER_MS'), 60_000);
  const abortOnBlock = toBoolean(getEnv('ABORT_ON_BLOCK'), true);
  const blockCooldownBaseMs = toInt(getEnv('BLOCK_COOLDOWN_BASE_MS'), 600_000);
  const blockCooldownMaxMs = toInt(getEnv('BLOCK_COOLDOWN_MAX_MS'), 3_600_000);
  const boardMirrorFallback = toBoolean(getEnv('BOARD_MIRROR_FALLBACK'), true);
  const ddosCheckCandidate = toBoolean(getEnv('DDOS_CHECK_CANDIDATE'), true);
  const crawlMode = toCrawlMode(getEnv('CRAWL_MODE'));
  const maxPagesPerPoll = toInt(getEnv('MAX_PAGES_PER_POLL'), 1);
  const maxItemsPerPoll = toInt(getEnv('MAX_ITEMS_PER_POLL'), 30);
  const startupMaxPagesPerPoll = toInt(getEnv('STARTUP_MAX_PAGES_PER_POLL'), maxPagesPerPoll);
  const startupMaxItemsPerPoll = toInt(getEnv('STARTUP_MAX_ITEMS_PER_POLL'), maxItemsPerPoll);
  const seenStateFile = getEnv('STATE_FILE_PATH') || '';
  const useFileState = toBoolean(getEnv('USE_FILE_STATE'), seenStateFile.length > 0);
  const useRedisState = toBoolean(getEnv('USE_REDIS_STATE'), false);
  const redisUrl = getEnv('REDIS_URL');
  const redisKeyPrefix = getEnv('REDIS_KEY_PREFIX') || 'hotdeal:seen:';
  const redisTtlSeconds = toInt(getEnv('REDIS_TTL_SECONDS'), 604_800);

  // State backend: explicit selection or backward-compatible derivation
  const stateBackendRaw = getEnv('STATE_BACKEND')?.trim().toLowerCase();
  const stateBackend: 'memory' | 'file' | 'redis' | 'dynamodb' =
    stateBackendRaw === 'redis' || stateBackendRaw === 'dynamodb' ||
    stateBackendRaw === 'file' || stateBackendRaw === 'memory'
      ? stateBackendRaw
      : useRedisState ? 'redis' : useFileState ? 'file' : 'memory';
  const dynamoTableName = getEnv('DYNAMODB_TABLE_NAME') || 'hotdeal-seen-posts';
  const dynamoTtlSeconds = toInt(getEnv('DYNAMODB_TTL_SECONDS'), 604_800);
  const dynamoRegion = getEnv('DYNAMODB_REGION') || getEnv('AWS_REGION');

  const leaderElectionEnabled = toBoolean(getEnv('LEADER_ELECTION_ENABLED'), false);
  const leaderElectionLeaseName = getEnv('LEADER_ELECTION_LEASE_NAME') || 'fmkorea-hotdeal-monitor';
  const leaderElectionNamespace =
    getEnv('LEADER_ELECTION_NAMESPACE') || getEnv('POD_NAMESPACE') || 'default';
  const leaderElectionIdentity =
    getEnv('LEADER_ELECTION_IDENTITY') || getEnv('POD_NAME') || `monitor-${process.pid}`;
  const leaderElectionLeaseDurationSeconds = toInt(getEnv('LEADER_ELECTION_LEASE_DURATION_SECONDS'), 30);
  const leaderElectionRenewIntervalMs = toInt(getEnv('LEADER_ELECTION_RENEW_INTERVAL_MS'), 10_000);
  const logLevel = toLogLevel(getEnv('LOG_LEVEL'));
  const pollOnce = getEnv('RUN_ONCE') === 'true';
  const userAgent =
    getEnv('USER_AGENT') ||
    'Mozilla/5.0 (compatible; FMKoreaHotdealMonitor/1.0; +https://example.com)';
  const playwrightWsEndpoint = getEnv('PLAYWRIGHT_WS_ENDPOINT');
  const playwrightCdpEndpoint = getEnv('PLAYWRIGHT_CDP_ENDPOINT');
  if (playwrightWsEndpoint && playwrightCdpEndpoint) {
    throw new Error('Configure only one of PLAYWRIGHT_WS_ENDPOINT and PLAYWRIGHT_CDP_ENDPOINT');
  }
  const playwrightExecutablePath = getEnv('PLAYWRIGHT_EXECUTABLE_PATH');
  const playwrightHeadless = toBoolean(getEnv('PLAYWRIGHT_HEADLESS'), true);
  const playwrightMobile = toBoolean(getEnv('PLAYWRIGHT_MOBILE'), true);
  const playwrightNavigationTimeoutMs = toInt(getEnv('PLAYWRIGHT_NAV_TIMEOUT_MS'), requestTimeoutMs);
  const playwrightWaitAfterLoadMs = toInt(getEnv('PLAYWRIGHT_WAIT_AFTER_LOAD_MS'), 900);
  // 대기형 챌린지("잠깐 기다리세요") 통과를 기다리는 최대 시간. 0이면 기다리지 않고 즉시 blocked.
  const playwrightChallengeWaitMs = Math.max(0, toInt(getEnv('PLAYWRIGHT_CHALLENGE_WAIT_MS'), 30_000));
  const playwrightPersistCookies = toBoolean(getEnv('PLAYWRIGHT_PERSIST_COOKIES'), true);
  const playwrightBlockResources = toBoolean(getEnv('PLAYWRIGHT_BLOCK_RESOURCES'), false);
  // Prometheus /metrics 포트. 0이면 서버를 띄우지 않는다(k8s 엔트리포인트에서만 사용).
  const metricsPort = Math.max(0, toInt(getEnv('METRICS_PORT'), 9464));
  const postSelector = getEnv('POST_SELECTOR');
  const linkSelector = getEnv('LINK_SELECTOR');
  const titleSelector = getEnv('TITLE_SELECTOR');
  const enableLegacyDomFallbackScrape = toBoolean(getEnv('ENABLE_LEGACY_DOM_FALLBACK_SCRAPE'), false);
  // 기본값 false: IPv6 경로 없는 클러스터에서 undici 의 Happy Eyeballs 가
  // AAAA ENETUNREACH 를 IPv4 시도까지 ETIMEDOUT 으로 무너뜨리는 걸 막는다. src/net.ts 참고.
  const networkAutoSelectFamily = toBoolean(getEnv('NETWORK_AUTO_SELECT_FAMILY'), false);
  const deliveryMaxAttempts = toInt(getEnv('DELIVERY_MAX_ATTEMPTS'), 3);
  const deliveryRetryBaseMs = toInt(getEnv('DELIVERY_RETRY_BASE_MS'), 500);
  const notifierTargets = toNotifierTargets(getEnv('NOTIFIER_TARGETS'));

  const keywords = splitKeywords(getEnv('ALERT_KEYWORDS')).filter(Boolean);

  const notifier: NotifierConfig = {
    slackWebhookUrl: getEnv('SLACK_WEBHOOK_URL'),
    slackBotToken: getEnv('SLACK_BOT_TOKEN'),
    slackChannel: getEnv('SLACK_CHANNEL'),
    telegramBotToken: getEnv('TELEGRAM_BOT_TOKEN'),
    telegramChatId: getEnv('TELEGRAM_CHAT_ID'),
    discordWebhookUrl: getEnv('DISCORD_WEBHOOK_URL'),
    targets: notifierTargets,
    dryRun: toBoolean(getEnv('DRY_RUN'), false),
    telegramMentionRules: parseTelegramMentionRules(getEnv('TELEGRAM_MENTION_RULES')),
  };

  return {
    boardUrl,
    boardUrls,
    crawlMode,
    requestIntervalMs,
    requestTimeoutMs,
    requestDelayMs,
    requestDelayJitterMs,
    requestIntervalJitterMs,
    abortOnBlock,
    blockCooldownBaseMs,
    blockCooldownMaxMs,
    boardMirrorFallback,
    ddosCheckCandidate,
    maxPagesPerPoll,
    maxItemsPerPoll,
    startupMaxPagesPerPoll,
    startupMaxItemsPerPoll,
    seenStateFile,
    useFileState,
    useRedisState,
    redisUrl,
    redisKeyPrefix,
    redisTtlSeconds,
    stateBackend,
    dynamoTableName,
    dynamoTtlSeconds,
    dynamoRegion,
    leaderElectionEnabled,
    leaderElectionLeaseName,
    leaderElectionNamespace,
    leaderElectionIdentity,
    leaderElectionLeaseDurationSeconds,
    leaderElectionRenewIntervalMs,
    logLevel,
    pollOnce,
    userAgent,
    playwrightWsEndpoint,
    playwrightCdpEndpoint,
    playwrightExecutablePath,
    playwrightHeadless,
    playwrightMobile,
    playwrightNavigationTimeoutMs,
    playwrightWaitAfterLoadMs,
    playwrightChallengeWaitMs,
    playwrightPersistCookies,
    playwrightBlockResources,
    metricsPort,
    postSelector,
    linkSelector,
    titleSelector,
    enableLegacyDomFallbackScrape,
    networkAutoSelectFamily,
    deliveryMaxAttempts,
    deliveryRetryBaseMs,
    notifier,
    keywords,
  } as MonitoringConfig & { notifier: NotifierConfig };
};

export type AppConfig = ReturnType<typeof getConfig>;
