import { createServer, type Server } from 'node:http';
import { logger } from './logger.js';

/**
 * 의존성 없는 Prometheus 메트릭 레지스트리 + /metrics 서버.
 * 메트릭 이름·라벨 조합은 고정이라 시작 시점에 전부 0으로 만들어 둔다 —
 * 그래야 한 번도 안 일어난 시리즈도 absent 없이 rate()가 계산된다.
 */

type Kind = 'counter' | 'gauge';

type SeriesDef = {
  name: string;
  help: string;
  kind: Kind;
  labels: Array<Record<string, string>>;
};

const DEFS: SeriesDef[] = [
  { name: 'hotdeal_process_start_time_seconds', help: 'Process start time (unix seconds).', kind: 'gauge', labels: [{}] },
  { name: 'hotdeal_is_leader', help: '1 if this pod holds leadership (or leader election is off).', kind: 'gauge', labels: [{}] },
  {
    name: 'hotdeal_poll_total',
    help: 'Poll cycles by result.',
    kind: 'counter',
    labels: ['success', 'partial', 'blocked', 'failed'].map((result) => ({ result })),
  },
  { name: 'hotdeal_last_success_timestamp_seconds', help: 'Completion time of the last success/partial cycle (0 if none).', kind: 'gauge', labels: [{}] },
  { name: 'hotdeal_consecutive_blocked', help: 'Consecutive anti-bot blocked cycles.', kind: 'gauge', labels: [{}] },
  { name: 'hotdeal_consecutive_failures', help: 'Consecutive failed cycles.', kind: 'gauge', labels: [{}] },
  { name: 'hotdeal_posts_fetched_total', help: 'Posts collected from boards.', kind: 'counter', labels: [{}] },
  { name: 'hotdeal_board_fetch_failed_total', help: 'Boards that parsed no posts (excluding block/deadline aborts).', kind: 'counter', labels: [{}] },
  {
    name: 'hotdeal_alerts_total',
    help: 'Posts alerted, by delivery result (dry-run not counted).',
    kind: 'counter',
    labels: ['sent', 'failed'].map((result) => ({ result })),
  },
  {
    name: 'hotdeal_challenge_total',
    help: 'Wait-type anti-bot challenges encountered, by outcome.',
    kind: 'counter',
    labels: ['passed', 'timeout', 'rejected'].map((outcome) => ({ outcome })),
  },
  { name: 'hotdeal_next_poll_timestamp_seconds', help: 'Scheduled time of the next poll (unix seconds).', kind: 'gauge', labels: [{}] },
];

const seriesKey = (name: string, labels: Record<string, string>): string => {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${v}"`);
  return parts.length > 0 ? `${name}{${parts.join(',')}}` : name;
};

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export type MetricsRegistry = ReturnType<typeof createMetricsRegistry>;

export const createMetricsRegistry = () => {
  const values = new Map<string, number>();

  const reset = (): void => {
    values.clear();
    for (const def of DEFS) {
      for (const labels of def.labels) {
        values.set(seriesKey(def.name, labels), 0);
      }
    }
    values.set('hotdeal_process_start_time_seconds', nowSeconds());
  };
  reset();

  const mustHave = (key: string): void => {
    if (!values.has(key)) {
      throw new Error(`unknown metric series: ${key}`);
    }
  };

  const inc = (name: string, labels: Record<string, string> = {}, by = 1): void => {
    const key = seriesKey(name, labels);
    mustHave(key);
    values.set(key, (values.get(key) ?? 0) + by);
  };

  const set = (name: string, value: number, labels: Record<string, string> = {}): void => {
    const key = seriesKey(name, labels);
    mustHave(key);
    values.set(key, value);
  };

  const get = (name: string, labels: Record<string, string> = {}): number | undefined =>
    values.get(seriesKey(name, labels));

  const render = (): string => {
    const lines: string[] = [];
    for (const def of DEFS) {
      lines.push(`# HELP ${def.name} ${def.help}`);
      lines.push(`# TYPE ${def.name} ${def.kind}`);
      for (const labels of def.labels) {
        const key = seriesKey(def.name, labels);
        lines.push(`${key} ${values.get(key) ?? 0}`);
      }
    }
    return `${lines.join('\n')}\n`;
  };

  return { inc, set, get, render, reset, nowSeconds };
};

/** 프로세스 전역 레지스트리. 테스트는 metrics.reset() 으로 초기화한다. */
export const metrics = createMetricsRegistry();

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/**
 * GET /metrics 서버를 띄운다. 포트 충돌 등으로 listen 에 실패해도 모니터 본체를
 * 죽이지 않고 경고만 남긴다. port 0 은 OS 임의 포트(테스트용) — "끔"은 호출부에서 판단.
 */
export const startMetricsServer = (
  port: number,
  registry: MetricsRegistry = metrics
): Promise<{ server: Server; port: number; close: () => Promise<void> } | undefined> =>
  new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      logger.warn('invalid METRICS_PORT; metrics server disabled', {
        event: 'metrics.server.failed',
        port,
        reason: 'port out of range 0..65535',
      });
      resolve(undefined);
      return;
    }

    const server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && path === '/metrics') {
        res.writeHead(200, { 'Content-Type': METRICS_CONTENT_TYPE });
        res.end(registry.render());
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found\n');
    });

    server.once('error', (error: Error) => {
      logger.warn('metrics server failed to start', {
        event: 'metrics.server.failed',
        port,
        reason: error.message,
      });
      resolve(undefined);
    });

    const onListening = (): void => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      logger.info({ event: 'metrics.server.listening', port: actualPort });
      resolve({
        server,
        port: actualPort,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    };

    try {
      server.listen(port, onListening);
    } catch (error: unknown) {
      logger.warn('metrics server failed to start', {
        event: 'metrics.server.failed',
        port,
        reason: error instanceof Error ? error.message : String(error),
      });
      resolve(undefined);
    }
  });
