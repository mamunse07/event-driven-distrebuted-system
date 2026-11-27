#!/usr/bin/env node
/**
 * Part 31.1 lab — the naive Dockerfile vs ShopFlow's production Dockerfile, for order-service.
 *
 *   1. cold builds (no cache): build context sent, time
 *   2. what is IN each image: size, layers, user, .env, tests, devDependencies, other services, the build CA,
 *      and whether the native Kafka client actually loads
 *   3. rebuilds with cache: after a code change, after a dependency change
 *   4. a secret passed as a build ARG vs as a build secret
 *
 *   node labs/part-31/image-lab.js        (needs Docker; base images: labs/part-31/base-image/build-local-base.sh)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const BASE = { BUILD_IMAGE: 'shopflow-lab/node:24-slim-build', RUNTIME_IMAGE: 'shopflow-lab/node:24-slim' };
const FAKE = 'lab-only-0000-not-a-real-key';                       // a value we can grep for, nothing real
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, ...opts });

function build({ tag, file, noCache = false, args = {} }) {
  const argv = ['build', '--progress=plain', '--network', 'host', '-f', file, '-t', tag,
    ...Object.entries(args).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]), ...(noCache ? ['--no-cache'] : []), '.'];
  const t0 = Date.now();
  const r = spawnSync('docker', argv, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
  const seconds = (Date.now() - t0) / 1000;
  if (r.status !== 0) throw new Error(`${tag}: build failed\n${r.stderr.slice(-3000)}`);
  const log = r.stderr;
  const step = log.match(/^#(\d+) \[[^\]]*\] RUN .*npm (ci|install)/m)?.[1];
  return { seconds: +seconds.toFixed(1), npmCached: !!step && new RegExp(`^#${step} CACHED`, 'm').test(log) };
}

// what the builder receives: COPY the whole context into a throw-away image and measure it (BuildKit's own
// "transferring context" is incremental between builds, so it under-reports on a warm machine)
function contextMB(ignoreFile) {
  const df = join(ROOT, 'labs/part-31/Dockerfile.ctxsize');
  writeFileSync(df, `FROM ${BASE.RUNTIME_IMAGE}\nCOPY . /ctx\nRUN du -sxm /ctx | cut -f1 > /size && find /ctx -type f | wc -l > /files\n`);
  if (ignoreFile) writeFileSync(`${df}.dockerignore`, readFileSync(join(ROOT, ignoreFile)));
  try {
    execFileSync('docker', ['build', '-q', '-f', df, '-t', 'lab31/ctx', '.'], { cwd: ROOT, stdio: 'ignore' });
    const out = inImage('lab31/ctx', 'echo $(cat /size) $(cat /files)').stdout.trim().split(' ');
    return { 'context MB': Number(out[0]), 'context files': Number(out[1]) };
  } finally { rmSync(df, { force: true }); rmSync(`${df}.dockerignore`, { force: true }); }
}

const inImage = (tag, script) => spawnSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'sh', tag, '-c', script], { encoding: 'utf8' });
function inspect(tag, app) {
  const yes = (cond) => (inImage(tag, `${cond} && echo yes || echo no`).stdout.trim() === 'yes' ? 'yes' : 'no');
  const unpacked = inImage(tag, 'du -sxm / 2>/dev/null | tail -1').stdout.split('\t')[0];
  const gz = execFileSync('sh', ['-c', `docker save ${tag} | gzip -1 | wc -c`], { encoding: 'utf8' });
  const layers = JSON.parse(sh('docker', ['image', 'inspect', tag]))[0].RootFS.Layers.length;
  const kafka = spawnSync('docker', ['run', '--rm', '--network', 'none', '-w', `${app}/services/order-service`, '--entrypoint', 'node', tag,
    '-e', "import('@confluentinc/kafka-javascript').then(()=>console.log('loads'),(e)=>console.log('FAILS: '+(e.message.match(/NODE_MODULE_VERSION \\d+[^.]*/g)||[e.message.slice(0,80)]).join(' / ')))"], { encoding: 'utf8' });
  return {
    'unpacked MB': Number(unpacked),
    'compressed MB (push/pull)': +(Number(gz) / 1e6).toFixed(0),
    layers,
    'runs as': inImage(tag, 'id -un').stdout.trim(),
    'can write its own code': yes(`touch ${app}/services/order-service/src/x.js 2>/dev/null`),
    '.env (with the fake key) inside': yes(`grep -rqs ${FAKE} ${app}/services/order-service`),
    'tests inside': yes(`test -d ${app}/services/order-service/test`),
    'devDependencies (vitest)': yes(`test -d ${app}/node_modules/vitest`),
    'other services\' code': yes(`test -d ${app}/services/payment-service/src`),
    'build-proxy CA inside': yes('test -f /usr/local/share/ca-certificates/lab-proxy-ca.crt || env | grep -q NODE_EXTRA_CA_CERTS'),
    'native Kafka client': kafka.stdout.trim() || kafka.stderr.trim().slice(0, 80),
  };
}

// a developer's local .env, exactly what .dockerignore is for (fake value, removed at the end)
const envFile = join(ROOT, 'services/order-service/.env');
writeFileSync(envFile, `PAYMENT_TOKEN_KEY=${FAKE}\n`);
const apiFile = join(ROOT, 'services/order-service/src/api.js');
const apiOriginal = readFileSync(apiFile, 'utf8');
const pkgFile = join(ROOT, 'services/order-service/package.json');
const pkgOriginal = readFileSync(pkgFile, 'utf8');
try {
  console.log('1. Cold builds (no cache), order-service');
  const cold = {
    naive: build({ tag: 'lab31/naive', file: 'labs/part-31/Dockerfile.naive', noCache: true }),
    production: build({ tag: 'lab31/prod', file: 'Dockerfile', noCache: true, args: { ...BASE, SERVICE: 'order-service', VERSION: '0.30.0' } }),
  };
  const ctx = { naive: contextMB('labs/part-31/Dockerfile.naive.dockerignore'), production: contextMB(null) };
  console.table(Object.fromEntries(Object.entries(cold).map(([k, v]) => [k, { ...ctx[k], 'build s': v.seconds }])));

  console.log('\n2. What is inside');
  console.table({ naive: inspect('lab31/naive', '/app'), production: inspect('lab31/prod', '/app') });

  console.log('\n3. Rebuilds with the cache');
  const rows = {};
  writeFileSync(apiFile, `${apiOriginal}// lab: a one-line code change ${Date.now()}\n`);
  rows['code change: naive'] = build({ tag: 'lab31/naive', file: 'labs/part-31/Dockerfile.naive' });
  rows['code change: production'] = build({ tag: 'lab31/prod', file: 'Dockerfile', args: { ...BASE, SERVICE: 'order-service', VERSION: '0.30.0' } });
  writeFileSync(apiFile, apiOriginal);
  writeFileSync(pkgFile, pkgOriginal.replace('"private": true,', `"private": true,\n  "description": "lab: a manifest change ${Date.now()}",`));
  rows['manifest change: production'] = build({ tag: 'lab31/prod', file: 'Dockerfile', args: { ...BASE, SERVICE: 'order-service', VERSION: '0.30.0' } });
  writeFileSync(pkgFile, pkgOriginal);
  console.table(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, { 'build s': v.seconds, 'npm step from cache': v.npmCached }])));

  console.log('\n4. A secret as a build ARG vs as a build secret');
  const dir = mkdtempSync(join(tmpdir(), 'lab31-'));
  writeFileSync(join(dir, 'Dockerfile.arg'), `FROM ${BASE.RUNTIME_IMAGE}\nARG NPM_TOKEN\nRUN echo "//registry.npmjs.org/:_authToken=\${NPM_TOKEN}" > /tmp/npmrc && echo install && rm /tmp/npmrc\n`);
  writeFileSync(join(dir, 'Dockerfile.secret'), `FROM ${BASE.RUNTIME_IMAGE}\nRUN --mount=type=secret,id=npm_token,env=NPM_TOKEN echo "//registry.npmjs.org/:_authToken=\${NPM_TOKEN}" > /tmp/npmrc && echo install && rm /tmp/npmrc\n`);
  writeFileSync(join(dir, 'token'), FAKE);
  execFileSync('docker', ['build', '-q', '-f', 'Dockerfile.arg', '--build-arg', `NPM_TOKEN=${FAKE}`, '-t', 'lab31/arg', '.'], { cwd: dir });
  execFileSync('docker', ['build', '-q', '-f', 'Dockerfile.secret', '--secret', `id=npm_token,src=${join(dir, 'token')}`, '-t', 'lab31/secret', '.'], { cwd: dir });
  for (const tag of ['lab31/arg', 'lab31/secret']) {
    const hist = sh('docker', ['history', '--no-trunc', '--format', '{{.CreatedBy}}', tag]);
    const line = hist.split('\n').find((l) => l.includes('npmrc')) ?? '';
    console.log(`  ${tag.padEnd(13)} token in \`docker history\`: ${hist.includes(FAKE) ? 'YES' : 'no '}  ${line.replace(/\s+/g, ' ').slice(0, 110)}`);
  }
  rmSync(dir, { recursive: true, force: true });
} finally {
  writeFileSync(apiFile, apiOriginal);
  writeFileSync(pkgFile, pkgOriginal);
  rmSync(envFile, { force: true });
  spawnSync('docker', ['image', 'rm', '-f', 'lab31/naive', 'lab31/prod', 'lab31/arg', 'lab31/secret', 'lab31/ctx'], { stdio: 'ignore' });
}
