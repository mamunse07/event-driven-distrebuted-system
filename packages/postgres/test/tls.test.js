// Part 37 — production refuses a database URL that would not verify the server.
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDatabaseTls } from '../src/index.js';

const ca = join(mkdtempSync(join(tmpdir(), 'ca-')), 'bundle.pem');
writeFileSync(ca, '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n');
const url = (q) => `postgresql://u:p@db.abc.eu-central-1.rds.amazonaws.com:5432/order_db${q ? `?${q}` : ''}`;

describe('checkDatabaseTls', () => {
  it('accepts verify-full with a readable CA file', () => {
    expect(() => checkDatabaseTls(url(`sslmode=verify-full&sslrootcert=${ca}`), { required: true })).not.toThrow();
  });
  it('refuses no TLS, weaker modes, a missing or unreadable CA — naming the fix', () => {
    expect(() => checkDatabaseTls(url(), { required: true })).toThrow(/sslmode=\(none\) — must be verify-full.*no sslrootcert/);
    for (const mode of ['require', 'verify-ca', 'prefer']) expect(() => checkDatabaseTls(url(`sslmode=${mode}&sslrootcert=${ca}`), { required: true })).toThrow(/must be verify-full/);
    expect(() => checkDatabaseTls(url('sslmode=verify-full&sslrootcert=/nope/bundle.pem'), { required: true })).toThrow(/not readable \(is the rds-ca ConfigMap mounted\?\)/);
  });
  it('checks nothing when not required (tests, the lab overlay)', () => {
    expect(() => checkDatabaseTls(url(), { required: false })).not.toThrow();
  });
});
