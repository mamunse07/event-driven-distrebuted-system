#!/usr/bin/env node
/**
 * Migration lint (Part 28.2) — fails CI on DDL that blocks a live table or breaks the version still running.
 * Scans services/<name>/src/adapters/persistence/migrations/* (.sql and .js).
 *
 *   INDEX-LOCKING   CREATE INDEX without CONCURRENTLY on a table this file did not create   → writes blocked for the build
 *                   DROP INDEX without CONCURRENTLY                                          → ACCESS EXCLUSIVE on the table
 *   NOT-NULL-ADD    ADD COLUMN … NOT NULL without DEFAULT                                    → fails on a non-empty table
 *   TYPE-CHANGE     ALTER COLUMN … TYPE                                                      → table rewrite under ACCESS EXCLUSIVE
 *   RENAME          RENAME COLUMN / RENAME TO                                                → the running version breaks (expand/contract)
 *   DROP            DROP COLUMN / DROP TABLE without a `-- contract:` line in the file       → only in an explicit contract step
 *   CONSTRAINT      ADD CONSTRAINT … CHECK/FOREIGN KEY without NOT VALID (existing table)    → full scan under a write-blocking lock
 *   SET-NOT-NULL    ALTER COLUMN … SET NOT NULL without a validated CHECK first              → full scan under ACCESS EXCLUSIVE
 *   BACKFILL        UPDATE / DELETE / INSERT … SELECT in a schema migration                  → one huge transaction; use a batched job
 *
 * Accept a finding with a reason in the file:   -- migration-lint: allow BACKFILL the table is empty at this release
 * Files that existed before Part 28 are grandfathered (GRANDFATHERED below): they already ran everywhere.
 *
 *   node tools/migration-lint.js        (exit 1 on findings)
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
// Ran in every environment before the lint existed; changing them now would change nothing.
const GRANDFATHERED = new Set([
  'auth-service/001_init', 'inventory-service/001_init', 'inventory-service/002_inbox', 'inventory-service/003_outbox_publisher',
  'order-service/001_init', 'order-service/002_checkout_saga', 'order-service/003_outbox_publisher',
  'order-service/004_idempotency_expiry', 'order-service/005_order_timeline',
  'payment-service/001_init', 'payment-service/002_refunds', 'payment-service/003_outbox_publisher',
  'payment-service/003_webhooks_and_reconciliation', 'reporting-service/001_init',
]);

const stripComments = (s) => s.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

/** @returns {{ rule: string, detail: string }[]} */
export function lintMigration(text) {
  const sql = stripComments(text);
  const allowed = new Set([...text.matchAll(/--\s*migration-lint:\s*allow\s+([A-Z-]+)\s+\S/g)].map((m) => m[1]));
  const created = new Set([...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi)].map((m) => m[1].toLowerCase()));
  const findings = [];
  const add = (rule, detail) => { if (!allowed.has(rule)) findings.push({ rule, detail }); };

  for (const m of sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?\w*\s*ON\s+(?:ONLY\s+)?(\w+)/gi)) {
    if (!m[1] && !created.has(m[2].toLowerCase())) add('INDEX-LOCKING', `CREATE INDEX on ${m[2]} without CONCURRENTLY`);
  }
  if (/DROP\s+INDEX\s+(?!CONCURRENTLY)/i.test(sql)) add('INDEX-LOCKING', 'DROP INDEX without CONCURRENTLY');
  for (const m of sql.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)([^,;]*)/gi)) {
    if (/NOT\s+NULL/i.test(m[2]) && !/DEFAULT/i.test(m[2])) add('NOT-NULL-ADD', `ADD COLUMN ${m[1]} NOT NULL without DEFAULT`);
  }
  if (/ALTER\s+COLUMN\s+\w+\s+(SET\s+DATA\s+)?TYPE/i.test(sql)) add('TYPE-CHANGE', 'ALTER COLUMN … TYPE rewrites the table');
  if (/RENAME\s+(COLUMN\s+)?\w+\s+TO|RENAME\s+TO/i.test(sql)) add('RENAME', 'rename breaks the version that is still running');
  if (/DROP\s+(COLUMN|TABLE)/i.test(sql) && !/--\s*contract:\s*\S/.test(text)) add('DROP', 'DROP outside a contract step (add `-- contract: <what was expanded, when>`)');
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?(\w+)\s+ADD\s+CONSTRAINT\s+\w+\s+(CHECK|FOREIGN\s+KEY)[^;]*/gi)) {
    if (!created.has(m[1].toLowerCase()) && !/NOT\s+VALID/i.test(m[0])) add('CONSTRAINT', `${m[2].toUpperCase()} on ${m[1]} without NOT VALID`);
  }
  if (/SET\s+NOT\s+NULL/i.test(sql) && !/VALIDATE\s+CONSTRAINT/i.test(sql)) add('SET-NOT-NULL', 'SET NOT NULL without a validated CHECK (… IS NOT NULL) first');
  if (/\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\s+\w+[^;]*\bSELECT\b/i.test(sql)) add('BACKFILL', 'data change inside a schema migration');
  return findings;
}

async function main() {
  let total = 0;
  for (const svc of await readdir(join(ROOT, 'services'))) {
    const dir = join(ROOT, 'services', svc, 'src/adapters/persistence/migrations');
    let files;
    try { files = await readdir(dir); } catch { continue; }
    for (const f of files.filter((x) => /\.(sql|js)$/.test(x))) {
      if (GRANDFATHERED.has(`${svc}/${f.replace(/\.(sql|js)$/, '')}`)) continue;
      for (const { rule, detail } of lintMigration(await readFile(join(dir, f), 'utf8'))) {
        console.log(`✖ ${svc}/${f}: ${rule} — ${detail}`);
        total += 1;
      }
    }
  }
  if (total) { console.log(`\n${total} migration finding(s). Fix, or accept with "-- migration-lint: allow <RULE> <reason>".`); process.exit(1); }
  console.log('✔ migration lint: no findings');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
