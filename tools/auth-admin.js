#!/usr/bin/env node
/**
 * auth-service runbook tool (Part 23) — auth_db only. Every command is an audited admin action:
 * run it from the ops bastion, never from a laptop with production credentials.
 *
 *   DATABASE_URL=…/auth_db node tools/auth-admin.js keys                       # signing keys and their state
 *   DATABASE_URL=… AUTH_KEY_ENCRYPTION_KEY=… node tools/auth-admin.js rotate-key   # new PENDING key; the worker activates it
 *   DATABASE_URL=… node tools/auth-admin.js grant-role mia@example.com customer admin
 *   DATABASE_URL=… node tools/auth-admin.js create-client order-service catalog.prices:read
 *        → prints the client secret ONCE; store it in the caller's secret store (Part 24)
 */
import pg from 'pg';
import { createKeyRepository } from '../services/auth-service/src/adapters/persistence/keys.repository.js';
import { createUserRepository } from '../services/auth-service/src/adapters/persistence/users.repository.js';
import { createClientRepository } from '../services/auth-service/src/adapters/persistence/clients.repository.js';
import { createKeyManager } from '../services/auth-service/src/application/key-manager.js';
import { newClientSecret } from '../services/auth-service/src/application/auth.js';

const ROLES = new Set(['customer', 'ops', 'admin']);              // docs/architecture/rbac.md
const [cmd, ...args] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let exitCode = 0;
try {
  if (cmd === 'keys') {
    for (const k of await createKeyRepository(pool).all()) console.log(`${k.state.padEnd(8)} ${k.kid}  created ${k.created_at.toISOString()}${k.retired_at ? `  retired ${k.retired_at.toISOString()}` : ''}`);
  } else if (cmd === 'rotate-key') {
    const km = createKeyManager({ keys: createKeyRepository(pool), kek: Buffer.from(process.env.AUTH_KEY_ENCRYPTION_KEY ?? '', 'base64'), publishBeforeUseMs: 0, retireAfterMs: 0 });
    console.log(`PENDING ${await km.rotate()} — published now; the worker activates it after KEY_PUBLISH_BEFORE_USE_MS`);
  } else if (cmd === 'grant-role') {
    const [email, ...roles] = args;
    const bad = roles.filter((r) => !ROLES.has(r));
    if (!email || roles.length === 0 || bad.length) throw new Error(`usage: grant-role <email> <${[...ROLES].join('|')}…>${bad.length ? ` (unknown: ${bad})` : ''}`);
    const r = await createUserRepository(pool).setRoles(email.trim().toLowerCase(), roles);
    if (!r) throw new Error(`no user ${email}`);
    console.log(`${r.id}: roles = ${r.roles.join(', ')} — effective at the user's next refresh (≤ 15 min)`);
  } else if (cmd === 'create-client') {
    const [clientId, ...scopes] = args;
    if (!clientId || scopes.length === 0) throw new Error('usage: create-client <client-id> <scope…>');
    const { secret, secretHash } = newClientSecret();
    await createClientRepository(pool).upsert({ clientId, secretHash, scopes });
    console.log(`client ${clientId} (${scopes.join(' ')})\nSERVICE_CLIENT_SECRET=${secret}\n(shown once — a second create-client replaces it)`);
  } else {
    throw new Error('commands: keys | rotate-key | grant-role <email> <role…> | create-client <id> <scope…>');
  }
} catch (err) {
  console.error(`✘ ${err.message}`);
  exitCode = 1;
}
await pool.end();
process.exit(exitCode);
