import { describe, it, expect } from 'vitest';
import { lintMigration } from '../../../tools/migration-lint.js';

const rules = (sql) => lintMigration(sql).map((f) => f.rule);

describe('Part 28.2 migration lint', () => {
  it('flags DDL that locks a live table or breaks the running version', () => {
    expect(rules('CREATE INDEX orders_x ON orders (customer_id);')).toEqual(['INDEX-LOCKING']);
    expect(rules('DROP INDEX outbox_unpublished_idx;')).toEqual(['INDEX-LOCKING']);
    expect(rules('ALTER TABLE orders ADD COLUMN vat_minor BIGINT NOT NULL;')).toEqual(['NOT-NULL-ADD']);
    expect(rules('ALTER TABLE payments ALTER COLUMN amount TYPE NUMERIC;')).toEqual(['TYPE-CHANGE']);
    expect(rules('ALTER TABLE payments RENAME COLUMN amount TO amount_minor;')).toEqual(['RENAME']);
    expect(rules('ALTER TABLE checkout_sagas DROP COLUMN payment_token;')).toEqual(['DROP']);
    expect(rules("ALTER TABLE orders ADD CONSTRAINT s CHECK (status <> '');")).toEqual(['CONSTRAINT']);
    expect(rules('ALTER TABLE orders ALTER COLUMN status SET NOT NULL;')).toEqual(['SET-NOT-NULL']);
    expect(rules('UPDATE orders SET status = 1;')).toEqual(['BACKFILL']);
  });

  it('accepts the safe forms, tables created in the same file, contract steps and reasoned exceptions', () => {
    expect(rules('CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON orders (x);')).toEqual([]);
    expect(rules('CREATE TABLE t (id INT); CREATE INDEX t_idx ON t (id);')).toEqual([]);
    expect(rules('ALTER TABLE orders ADD COLUMN vat_minor BIGINT NOT NULL DEFAULT 0;')).toEqual([]);
    expect(rules("ALTER TABLE orders ADD CONSTRAINT s CHECK (status <> '') NOT VALID;")).toEqual([]);
    expect(rules('-- contract: payment_token_enc since 0.28.0\nALTER TABLE checkout_sagas DROP COLUMN payment_token;')).toEqual([]);
    expect(rules('-- migration-lint: allow BACKFILL the table has at most a few hundred rows\nUPDATE t SET x = 1;')).toEqual([]);
    expect(rules('-- CREATE INDEX in a comment does not count\nSELECT 1;')).toEqual([]);
  });
});
