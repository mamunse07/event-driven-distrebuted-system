#!/usr/bin/env node
/**
 * Part 28.3 BACKFILL for the payment-token expand-and-contract: seal every plaintext token that has no blob
 * yet (rows written by 0.27 pods during the rollout), in small batches, outside any schema migration.
 *
 *   DATABASE_URL=… PAYMENT_TOKEN_KEY=… node tools/payment-token-backfill.js                     # 0.28: fill the blob
 *   DATABASE_URL=… PAYMENT_TOKEN_KEY=… node tools/payment-token-backfill.js --clear-plaintext   # 0.29: also null the plaintext
 *
 * --clear-plaintext only after EVERY pod runs ≥ 0.28: a 0.27 pod cannot read the blob (Part 28.5).
 * Batches of `--batch` rows (default 500), each its own short transaction with FOR UPDATE SKIP LOCKED, so it never
 * waits on, or blocks, a saga that is being handled right now; rows it skips are caught by the next run.
 * Idempotent: run it again until it reports 0.
 */
import pg from 'pg';
import { createTokenSealer } from '../services/order-service/src/adapters/persistence/token-sealer.js';

export async function backfillPaymentTokens(pool, sealer, { clearPlaintext = false, batch = 500 } = {}) {
  let sealed = 0;
  let cleared = 0;
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT order_id, payment_token, payment_token_enc FROM checkout_sagas
          WHERE payment_token IS NOT NULL AND (payment_token_enc IS NULL OR $1)
          ORDER BY order_id LIMIT $2 FOR UPDATE SKIP LOCKED`, [clearPlaintext, batch]);
      for (const r of rows) {
        // Always a FRESH seal when clearing: the migration-007 trigger reads "plaintext wiped, blob unchanged" as an
        // old-version wipe and nulls the blob — re-using the existing blob here would destroy the token.
        const enc = r.payment_token_enc && !clearPlaintext ? r.payment_token_enc : sealer.seal(r.payment_token, r.order_id);
        if (!r.payment_token_enc) sealed += 1;
        if (clearPlaintext) cleared += 1;
        await client.query(
          'UPDATE checkout_sagas SET payment_token_enc = $2, payment_token = CASE WHEN $3 THEN NULL ELSE payment_token END WHERE order_id = $1',
          [r.order_id, enc, clearPlaintext]);
      }
      await client.query('COMMIT');
      if (rows.length < batch) return { sealed, cleared };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const key = Buffer.from(process.env.PAYMENT_TOKEN_KEY ?? '', 'base64');
  const args = process.argv.slice(2);
  const batchArg = args.indexOf('--batch');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, application_name: 'payment-token-backfill' });
  try {
    const r = await backfillPaymentTokens(pool, createTokenSealer(key), {
      clearPlaintext: args.includes('--clear-plaintext'),
      batch: batchArg >= 0 ? Number(args[batchArg + 1]) : 500,
    });
    console.log(`sealed ${r.sealed}, plaintext cleared ${r.cleared}`);
  } finally {
    await pool.end();
  }
}
