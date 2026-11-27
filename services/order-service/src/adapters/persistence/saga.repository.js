/**
 * SagaStore port — PostgreSQL adapter for checkout_sagas (Part 16.4).
 * Every method runs inside the caller's transaction. Lock order is ALWAYS orders → checkout_sagas:
 * event handlers lock the order first (orders.lockById), and claimDue() does the same, so the
 * two can never deadlock.
 */
const fromRow = (r, paymentToken) => ({
  orderId: r.order_id,
  awaiting: r.awaiting,
  deadlineAt: r.deadline_at,
  attempts: r.attempts,
  correlationId: r.correlation_id,
  paymentToken,
  contactEmail: r.contact_email,
  reservationLost: r.reservation_lost,
  refundPaymentId: r.refund_payment_id,
  refundStatus: r.refund_status,
});

/*
 * Part 28.3 — the payment token, expand-and-contract (migration 007):
 *   'plaintext'  Part 16–27 behaviour: payment_token only. (No sealer: the repository as tests built it.)
 *   'dual'       release 0.28: write BOTH columns, read the blob first. 0.27 pods still running (or a rollback
 *                to 0.27) read payment_token and keep working.
 *   'encrypted'  release 0.29: write the blob only and null the plaintext on every write; read blob ?? plaintext
 *                (rows written by 0.27/0.28 that the backfill has not reached yet).
 * Contract (0.30): payment_token dropped; this switch goes away.
 */
const INSERT_PLAINTEXT = `INSERT INTO checkout_sagas (order_id, awaiting, deadline_at, correlation_id, payment_token, contact_email)
  VALUES ($1, $2, $3, $4, $5, $6)`;
const INSERT_WITH_BLOB = `INSERT INTO checkout_sagas (order_id, awaiting, deadline_at, correlation_id, payment_token, contact_email, payment_token_enc)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;
const UPDATE_PLAINTEXT = `UPDATE checkout_sagas
    SET awaiting = $2, deadline_at = $3, attempts = $4, payment_token = $5, contact_email = $6,
        reservation_lost = $7, refund_payment_id = $8, refund_status = $9, updated_at = now()
  WHERE order_id = $1`;
const UPDATE_WITH_BLOB = `UPDATE checkout_sagas
    SET awaiting = $2, deadline_at = $3, attempts = $4, payment_token = $5, contact_email = $6,
        reservation_lost = $7, refund_payment_id = $8, refund_status = $9, updated_at = now(), payment_token_enc = $10
  WHERE order_id = $1`;

export function createSagaRepository({ sealer = null, tokenStorage = sealer ? 'dual' : 'plaintext' } = {}) {
  if (!['plaintext', 'dual', 'encrypted'].includes(tokenStorage)) throw new Error(`unknown token storage ${tokenStorage}`);
  if (tokenStorage !== 'plaintext' && !sealer) throw new Error(`token storage ${tokenStorage} needs a sealer`);
  const plain = (saga) => (tokenStorage === 'encrypted' ? null : saga.paymentToken ?? null);
  const blob = (saga) => (tokenStorage === 'plaintext' ? undefined : sealer.seal(saga.paymentToken ?? null, saga.orderId));
  const token = (r) => (r.payment_token_enc ? sealer.open(r.payment_token_enc, r.order_id) : r.payment_token);
  const read = (r) => fromRow(r, tokenStorage === 'plaintext' ? r.payment_token : token(r));

  return {
    async insert(tx, saga) {
      const enc = tokenStorage !== 'plaintext';
      await tx.query(enc ? INSERT_WITH_BLOB : INSERT_PLAINTEXT,
        [saga.orderId, saga.awaiting, saga.deadlineAt, saga.correlationId, plain(saga), saga.contactEmail ?? null,
          ...(enc ? [blob(saga)] : [])]);
    },

    /** Call AFTER orders.lockById(tx, orderId): the order row lock already serialises access. */
    async get(tx, orderId) {
      const { rows: [row] } = await tx.query('SELECT * FROM checkout_sagas WHERE order_id = $1', [orderId]);
      return row ? read(row) : null;
    },

    async save(tx, saga) {
      const enc = tokenStorage !== 'plaintext';
      await tx.query(enc ? UPDATE_WITH_BLOB : UPDATE_PLAINTEXT,
        [saga.orderId, saga.awaiting, saga.deadlineAt, saga.attempts, plain(saga),
          saga.contactEmail, saga.reservationLost, saga.refundPaymentId, saga.refundStatus, ...(enc ? [blob(saga)] : [])]);
    },

    /**
     * Claims ONE saga whose deadline has passed by locking its ORDER row with SKIP LOCKED:
     * several worker replicas can poll at once, each gets a different saga, nobody waits.
     * @returns {Promise<string|null>} orderId
     */
    /*
     * Erratum (Part 19): until Part 18 this was `FOR UPDATE OF o`. Race: replica B reads saga X as
     * due, replica A handles X and commits, then B locks X's order row. PostgreSQL re-checks the WHERE
     * clause only against the NEWEST version of rows it LOCKS; `s` was not locked, so B saw the OLD
     * deadline and handled X a second time (attempts 2, an extra resend). Locking `s` too makes the
     * re-check see the new deadline. SKIP LOCKED never waits, so the extra lock cannot deadlock.
     */
    async claimDue(tx, now) {
      const { rows: [row] } = await tx.query(
        `SELECT o.id FROM orders o
           JOIN checkout_sagas s ON s.order_id = o.id
          WHERE s.deadline_at <= $1
          ORDER BY s.deadline_at
          LIMIT 1
          FOR UPDATE OF o, s SKIP LOCKED`,
        [now],
      );
      return row?.id ?? null;
    },

    /** Stuck-saga report (Part 16.5): how many sagas wait for what, and the oldest deadline. */
    async summary(db, now) {
      const { rows } = await db.query(
        // Part 38.14: + the age of the OLDEST running saga. "overdue" alone flapped in the cascade lab: every
        // re-send moves the deadline, so 180 orders pending for 2½ minutes showed 0–8 overdue at any moment.
        `SELECT s.awaiting, count(*)::int AS sagas, min(s.deadline_at) AS oldest_deadline,
                count(*) FILTER (WHERE s.deadline_at < $1)::int AS overdue,
                max(s.attempts)::int AS max_attempts,
                COALESCE(extract(epoch FROM ($1 - min(o.created_at))), 0)::float8 AS oldest_age_s
           FROM checkout_sagas s JOIN orders o ON o.id = s.order_id
          WHERE s.awaiting IS NOT NULL GROUP BY s.awaiting ORDER BY s.awaiting`,
        [now],
      );
      return rows;
    },
  };
}
