import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileSecrets } from '../src/file-secrets.js';

describe('Part 31.5 withFileSecrets: NAME_FILE → NAME', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secrets-'));
  const file = join(dir, 'db_url');
  writeFileSync(file, 'postgresql://order:local-dev-only@db/order\n');

  it('reads the file, drops one trailing newline, removes the _FILE key, leaves the rest', () => {
    const env = withFileSecrets({ DATABASE_URL_FILE: file, PORT: '3000' });
    expect(env).toEqual({ DATABASE_URL: 'postgresql://order:local-dev-only@db/order', PORT: '3000' });
  });
  it('NAME and NAME_FILE together is an error', () => {
    expect(() => withFileSecrets({ DATABASE_URL: 'x', DATABASE_URL_FILE: file })).toThrow(/both DATABASE_URL and DATABASE_URL_FILE/);
  });
  it('an unreadable file names the variable and the path, never a value', () => {
    expect(() => withFileSecrets({ PAYMENT_TOKEN_KEY_FILE: join(dir, 'missing') })).toThrow(/PAYMENT_TOKEN_KEY_FILE points to .*missing.*ENOENT/);
  });
});
