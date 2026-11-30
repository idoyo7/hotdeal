import { unlinkSync, writeFileSync } from 'node:fs';
import { getConfig } from '../config.js';
import { applyNetworkFamilyPolicy, logStartupTimezone } from '../net.js';
import { setLogLevel, logger, compact } from '../logger.js';
import { closeSharedBrowser } from '../monitor.js';
import { metrics, startMetricsServer } from '../metrics.js';
import { LeaderElector } from '../leaderElection.js';
import { createStateStore } from '../state/factory.js';
import { pollOnce } from '../app/poll.js';
import {
  validateNotifierConfig,
  NotifierConfigError,
} from '../app/validateNotifierConfig.js';
import {
  computeNextWaitMs,
  loadStateStoreSafely,
  runPollAttempt,
  runOnceFailed,
  selectPollPhase,
  incompleteCycleError,
  type PollLoopState,
} from './pollLoop.js';

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const readinessPath = '/tmp/monitor-ready';

const setReadinessMarker = (ready: boolean): void => {
  try {
    if (ready) {
      writeFileSync(readinessPath, 'ready\n', 'utf8');
      return;
    }
    unlinkSync(readinessPath);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.debug('readiness marker update failed', {
      event: 'monitor.readiness.markerFailed',
      ready,
      path: readinessPath,
      reason,
    });
  }
};

const waitUntilNextPollOrShutdown = async (
  totalMs: number,
  shouldStop: () => boolean
): Promise<void> => {
  let remaining = Math.max(0, totalMs);
  while (remaining > 0) {
    if (shouldStop()) {
      return;
    }
    const chunk = Math.min(1_000, remaining);
    await wait(chunk);
    remaining -= chunk;
  }
};

const main = async (): Promise<void> => {
  setReadinessMarker(false);
  const config = getConfig();
  setLogLevel(config.logLevel);
  applyNetworkFamilyPolicy(config.networkAutoSelectFamily);
  logStartupTimezone();
  let shutdownRequested = false;

  // standby Pod 도 지표를 내야 하므로 리더 선출/상태 저장소 초기화보다 먼저 listen 한다.
  metrics.set('hotdeal_is_leader', config.leaderElectionEnabled ? 0 : 1);
  const metricsServer =
    config.metricsPort > 0 ? await startMetricsServer(config.metricsPort) : undefined;

  const requestShutdown = (signal: NodeJS.Signals): void => {
    if (shutdownRequested) {
      return;
    }
    shutdownRequested = true;
    setReadinessMarker(false);
    logger.info({
      event: 'monitor.shutdown.requested',
      signal,
    });
  };

  process.once('SIGTERM', () => requestShutdown('SIGTERM'));
  process.once('SIGINT', () => requestShutdown('SIGINT'));

  // 리더십이 바뀌는 즉시 지표에 반영한다(폴 전후에만 갱신하면 쿨다운 중 Lease 상실을 놓친다).
  // 리더를 잃으면 이 Pod 의 차단·실패 횟수와 다음 폴 시각도 내려, 새 리더 기준으로만 알람이 울리게 한다.
  const onLeadershipChange = (isLeader: boolean): void => {
    metrics.set('hotdeal_is_leader', isLeader ? 1 : 0);
    if (!isLeader) {
      metrics.set('hotdeal_consecutive_blocked', 0);
      metrics.set('hotdeal_consecutive_failures', 0);
      metrics.set('hotdeal_next_poll_timestamp_seconds', 0);
    }
  };
  const isCurrentLeader = (): boolean => !config.leaderElectionEnabled || leaderElector.hasLeadership();

  const leaderElector = new LeaderElector({
    onLeadershipChange,
    enabled: config.leaderElectionEnabled,
    leaseName: config.leaderElectionLeaseName,
    namespace: config.leaderElectionNamespace,
    identity: config.leaderElectionIdentity,
    leaseDurationSeconds: config.leaderElectionLeaseDurationSeconds,
    renewIntervalMs: config.leaderElectionRenewIntervalMs,
  });

  await leaderElector.start();

  const store = await createStateStore(config);
  await loadStateStoreSafely(store);

  // Notifier config validation
  try {
    const notifierStatus = validateNotifierConfig(config);

    logger.info({
      event: 'monitor.startup.notifierTargets',
      targets:
        notifierStatus.selectedTargets.length === 0
          ? ['auto']
          : notifierStatus.selectedTargets,
      explicitlySelected: notifierStatus.explicitlySelected,
    });
  } catch (error: unknown) {
    if (error instanceof NotifierConfigError) {
      logger.error('invalid notifier configuration', undefined, {
        event: 'monitor.config.invalid',
        target: error.target,
        missing: error.missing,
        dryRun: config.notifier.dryRun,
      });
      process.exit(1);
    }
    throw error;
  }

  logger.debug('state store selected', {
    event: 'monitor.startup.stateStore',
    mode: store.backendName,
    persistsOnWrite: store.persistsOnWrite,
  });

  if (config.keywords.length === 0) {
    logger.debug('all posts notification mode enabled', {
      event: 'monitor.startup.noKeywordFilter',
    });
  }

  if (config.leaderElectionEnabled) {
    logger.debug('leader election enabled', {
      event: 'leaderElection.enabled',
      lease: `${config.leaderElectionNamespace}/${config.leaderElectionLeaseName}`,
      identity: config.leaderElectionIdentity,
      leaseDurationSeconds: config.leaderElectionLeaseDurationSeconds,
      renewIntervalMs: config.leaderElectionRenewIntervalMs,
    });
  }

  setReadinessMarker(true);
  logger.debug('monitor readiness enabled', {
    event: 'monitor.readiness.enabled',
    path: readinessPath,
  });

  let firstRun = true;
  // 폴링 옵션은 정적이라 매 사이클 로그에 싣지 않고, 값이 바뀔 때만 1줄 남긴다.
  // startup(5p/120i) → steady(1p/30i) 전환이 유일한 변화 지점이다.
  let lastPollOptionsKey: string | undefined;
  let pollLoopState: PollLoopState = { consecutiveFailures: 0 };
  try {
    while (true) {
      if (shutdownRequested) {
        break;
      }

      pollLoopState = await runPollAttempt(
        async () => {
          if (config.leaderElectionEnabled) {
            await leaderElector.waitForLeadership(() => shutdownRequested);
            if (shutdownRequested) {
              return { cancelled: true };
            }
          }

          const phase = selectPollPhase(firstRun, pollLoopState.lastFailureBlocked);
          const useStartup = phase === 'startup';
          const maxPagesPerPoll = useStartup
            ? Math.max(1, config.startupMaxPagesPerPoll)
            : Math.max(1, config.maxPagesPerPoll);
          const maxItemsPerPoll = useStartup
            ? Math.max(1, config.startupMaxItemsPerPoll)
            : Math.max(1, config.maxItemsPerPoll);

          const pollOptions = {
            intervalMs: config.requestIntervalMs,
            intervalJitterMs: config.requestIntervalJitterMs,
            maxPagesPerPoll,
            maxItemsPerPoll,
            pollOnce: config.pollOnce,
          };
          const pollOptionsKey = JSON.stringify(pollOptions);
          if (pollOptionsKey !== lastPollOptionsKey) {
            logger.info({
              event: 'monitor.poll.options',
              phase,
              options: pollOptions,
            });
            lastPollOptionsKey = pollOptionsKey;
          }

          const cycleStartedAt = Date.now();
          const cycleResult = await pollOnce(config, store, {
            maxPagesPerPoll,
            maxItemsPerPoll,
          });
          // 사이클이 끝까지 돌아야(부분 성공 포함) false. 비차단 실패의 재시도는 startup 페이지 수를
          // 다시 쓴다(백필이 결국 성공해야 하므로 의도된 동작). 차단 실패 뒤 재시도는
          // selectPollPhase 가 steady 로 돌려 요청량을 줄인다. 브라우저 마감으로 순회를 못 마친
          // 사이클(technicalAbort)도 백필이 끝난 게 아니므로 유지한다.
          if (!cycleResult.technicalAbort) {
            firstRun = false;
          }

          logger.info({
            event: 'monitor.cycle.completed',
            result: compact({
              candidates: cycleResult.candidateCount,
              fresh: cycleResult.freshCount,
              notified: cycleResult.notifiedPostCount,
              dryRun: cycleResult.dryRunPostCount,
              failed: cycleResult.failedPostCount,
              skippedAlreadyProcessed: cycleResult.skippedAlreadyProcessedCount,
              stateCheckFailed: cycleResult.stateCheckFailedCount,
            }),
            ...(cycleResult.blocked ? { partial: true } : {}),
            ...(cycleResult.technicalAbort ? { technicalAbort: true } : {}),
            durationMs: Date.now() - cycleStartedAt,
          });

          // 알림·claim/save 는 pollOnce 에서 끝났다. 순회 미완료면 실패로 집계(성공 시각 미갱신, 비차단 실패 +1).
          const incomplete = incompleteCycleError(cycleResult);
          if (incomplete) {
            throw incomplete;
          }

          return { blocked: cycleResult.blocked };
        },
        pollLoopState,
        setReadinessMarker,
        (outcome) => {
          metrics.inc('hotdeal_poll_total', { result: outcome });
          if (outcome === 'success' || outcome === 'partial') {
            metrics.set('hotdeal_last_success_timestamp_seconds', metrics.nowSeconds());
          }
        }
      );
      // 사이클 도중 Lease 를 잃었다면 되살리지 않는다 — 현재 리더만 이 값들을 낸다.
      if (isCurrentLeader()) {
        metrics.set('hotdeal_consecutive_failures', pollLoopState.consecutiveFailures);
        metrics.set('hotdeal_consecutive_blocked', pollLoopState.consecutiveBlocked ?? 0);
      }

      if (shutdownRequested) {
        break;
      }

      if (config.pollOnce) {
        if (runOnceFailed(pollLoopState)) {
          throw new Error('poll cycle failed in run-once mode');
        }
        break;
      }
      const waitMs = computeNextWaitMs(pollLoopState, config);
      if (pollLoopState.lastFailureBlocked) {
        logger.warn('anti-bot block; cooling down before next poll', {
          event: 'monitor.poll.cooldown',
          waitMs,
          consecutiveBlocked: pollLoopState.consecutiveBlocked,
        });
      } else if (config.requestIntervalJitterMs > 0) {
        logger.info({
          event: 'monitor.poll.scheduled',
          waitMs,
        });
      }
      if (isCurrentLeader()) {
        metrics.set('hotdeal_next_poll_timestamp_seconds', metrics.nowSeconds() + Math.ceil(waitMs / 1000));
      }
      await waitUntilNextPollOrShutdown(waitMs, () => shutdownRequested);
    }
  } finally {
    setReadinessMarker(false);
    await closeSharedBrowser();
    await leaderElector.close({ releaseLease: shutdownRequested });
    await store.close();
    await metricsServer?.close();
  }
};

main().catch((error) => {
  logger.error('monitor process failed', error, {
    event: 'monitor.process.failed',
  });
  process.exit(1);
});
