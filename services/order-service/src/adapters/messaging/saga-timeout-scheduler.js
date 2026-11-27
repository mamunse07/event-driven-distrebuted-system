/**
 * Saga timeout scheduler (Part 16.5): a polling loop over checkout_sagas.deadline_at.
 *
 * Why polling the database and not "delayed messages" in a broker: the deadline is written in the
 * SAME transaction as the saga step that starts waiting, so a crash can never leave a saga without
 * its timer — and moving or cancelling a timer is just an UPDATE. Several replicas may run this
 * loop: claimDue() uses FOR UPDATE SKIP LOCKED (the Part 13 queue pattern).
 *
 * Part 26.5: with a clockGuard, a tick runs only while this process's clock agrees with the database's
 * (a pod running fast would time out sagas that are still within their window).
 */
export function createSagaTimeoutScheduler({ checkoutSaga, logger, intervalMs = 1_000, batch = 100, clockGuard = null }) {
  let timer = null;
  let running = null;
  let stopped = true;

  async function tick() {
    try {
      const handled = clockGuard
        ? (await clockGuard.run('saga-timeouts', () => checkoutSaga.processDueTimeouts({ limit: batch }))) ?? 0
        : await checkoutSaga.processDueTimeouts({ limit: batch });
      // a full batch means there may be more: go again right away instead of waiting
      if (!stopped) timer = setTimeout(() => { running = tick(); }, handled === batch ? 0 : intervalMs);
    } catch (err) {
      logger.error({ err: err.message }, 'saga timeout tick failed — retrying');
      if (!stopped) timer = setTimeout(() => { running = tick(); }, intervalMs * 5);
    }
  }

  return {
    name: 'saga-timeout-scheduler',
    async start() { stopped = false; running = tick(); },
    async stop() { stopped = true; clearTimeout(timer); await running; },
  };
}
