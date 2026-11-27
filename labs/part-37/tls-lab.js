// Part 37 lab (driven by tls-lab.sh): what each connection URL does against TLS servers named for their endpoints.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { checkDatabaseTls } from '@shopflow/postgres';
import { createRedis } from '@shopflow/cache';

const W = process.argv[2];
const ENDPOINT = 'shopflow-lab-order.abc123.eu-central-1.rds.amazonaws.com';
const ALIAS = 'postgres.production.shopflow.internal';
const REDIS = 'master.shopflow-lab.abc123.euc1.cache.amazonaws.com';
const pgUrl = (host, q) => `postgresql://postgres:postgres@${host}:5432/postgres${q ? `?${q}` : ''}`;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const short = (e) => (e.code ? `${e.code}: ` : '') + e.message.split('\n')[0].slice(0, 200);

async function tryPg(label, url) {
  try {
    checkDatabaseTls(url, { required: true });
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
    await c.connect();
    const { rows: [r] } = await c.query('SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    await c.end();
    console.log(`  ✓ ${label}\n      connected — ssl=${r.ssl} ${r.version} ${r.cipher}`);
  } catch (e) { console.log(`  ✗ ${label}\n      ${short(e)}`); }
}
async function tryRedis(label, url, opts = {}) {
  let r;
  let lastError;
  try {
    r = createRedis({ url, logger: quiet, name: 'lab', requireTls: true, connectTimeoutMs: 1_500, ...opts });
    r.client.on('error', (e) => { lastError = e; });    // createRedis reconnects forever; the reason is here
    await Promise.race([r.client.connect(), new Promise((_, rej) => setTimeout(() => rej(lastError ?? new Error('no connection in 2 s')), 2_000))]);
    console.log(`  ✓ ${label}\n      PING → ${await r.client.ping()}`);
  } catch (e) { console.log(`  ✗ ${label}\n      ${short(e)}`); }
  await r?.stop();
}

const ca = join(W, 'ca.pem');
const stranger = join(W, 'stranger.pem');
console.log('\n== PostgreSQL (production rules: checkDatabaseTls with required=true, then a real connection)');
await tryPg('no TLS parameters (the Part 34 URL)', pgUrl(ENDPOINT));
await tryPg('sslmode=require, no CA', pgUrl(ENDPOINT, 'sslmode=require'));
await tryPg('verify-full, CA file not mounted', pgUrl(ENDPOINT, 'sslmode=verify-full&sslrootcert=/etc/shopflow/rds-ca/global-bundle.pem'));
await tryPg('verify-full, the RDS endpoint name, the right CA', pgUrl(ENDPOINT, `sslmode=verify-full&sslrootcert=${ca}`));
await tryPg('verify-full, OUR ALIAS (postgres.production.shopflow.internal)', pgUrl(ALIAS, `sslmode=verify-full&sslrootcert=${ca}`));
await tryPg('verify-full, the endpoint, a STRANGER\'s CA (a server we must not trust)', pgUrl(ENDPOINT, `sslmode=verify-full&sslrootcert=${stranger}`));

console.log('\n== Redis (ElastiCache-like: TLS only, AUTH token)');
const token = 'lab-only-redis-token';
const labCa = readFileSync(ca);
await tryRedis('redis:// (the Part 34 URL)', `redis://${REDIS}:6390`);
await tryRedis('rediss://, endpoint name, token', `rediss://:${token}@${REDIS}:6390`, { ca: labCa });
await tryRedis('rediss://, OUR ALIAS', `rediss://:${token}@redis.production.shopflow.internal:6390`, { ca: labCa });
await tryRedis('rediss://, endpoint, no token', `rediss://${REDIS}:6390`, { ca: labCa });
