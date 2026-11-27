#!/usr/bin/env node
/**
 * Part 33 lab — who gets through to product-service's sidecar (port 8443, mTLS + RBAC)?
 *
 *   node tls-probe.js '{"host":"10.42.0.12","port":8443,"ca":"/etc/mesh/ca.crt","cert":"...","key":"..."}'
 *
 * Tries: plain HTTP · TLS without a client certificate · TLS with the given certificate · the app port directly.
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';

const o = JSON.parse(process.argv[2]);
const path = '/internal/prices?skus=SKU-1';
const attempt = (mod, options) => new Promise((resolve) => {
  const req = mod.request({ host: o.host, path, timeout: 2_000, ...options }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve(`HTTP ${res.statusCode}${res.statusCode >= 400 ? ` ${body.slice(0, 60).trim()}` : ''}`));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (err) => resolve(`error: ${err.code ?? err.message}`));
  req.end();
});

const ca = readFileSync(o.ca);
const tls = { port: o.port, ca, servername: 'product-service', checkServerIdentity: () => undefined, agent: false };
console.log(JSON.stringify({
  plaintextToSidecar: await attempt(http, { port: o.port }),
  tlsWithoutClientCert: await attempt(https, tls),
  tlsWithClientCert: o.cert ? await attempt(https, { ...tls, cert: readFileSync(o.cert), key: readFileSync(o.key) }) : 'n/a',
  appPortDirect: await attempt(http, { port: o.appPort ?? 8080 }),
}));
