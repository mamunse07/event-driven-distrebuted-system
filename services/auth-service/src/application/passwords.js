import { scrypt as scryptCb, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import argon2 from 'argon2';

const scrypt = promisify(scryptCb);

/**
 * Password hashing.
 *   Part 23.1: scrypt (built into Node), stored as  scrypt$N$r$p$<salt b64>$<hash b64>
 *   Part 24.6: argon2id (OWASP's first choice, package `argon2`, prebuilt binaries), stored in the
 *              standard PHC format  $argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>
 * verify() accepts BOTH formats, so existing scrypt hashes keep working. needsRehash() is true for any
 * hash that is not the configured algorithm + parameters, so login upgrades it while the plain password
 * is in hand (ADR-020). No user is forced to reset a password.
 *
 * Default argon2id m=19 MiB, t=2, p=1: OWASP's minimum setting — 32 ms on the lab CPU (Part 24 lab C),
 * less memory per concurrent login than scrypt's 32 MiB.
 */
export const DEFAULT_ARGON2 = Object.freeze({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
export const DEFAULT_SCRYPT = Object.freeze({ N: 2 ** 15, r: 8, p: 3 });
const KEY_LEN = 32;
const maxmem = ({ N, r, p }) => 128 * N * r * p + 64 * 1024 * 1024;
const norm = (password) => password.normalize('NFKC');

async function scryptHash(password, params) {
  const salt = randomBytes(16);
  const key = await scrypt(norm(password), salt, KEY_LEN, { ...params, maxmem: maxmem(params) });
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function scryptVerify(password, stored) {
  const [, N, r, p, saltB64, hashB64] = stored.split('$');
  const ps = { N: Number(N), r: Number(r), p: Number(p) };
  const expected = Buffer.from(hashB64 ?? '', 'base64');
  if (!expected.length || !Number.isInteger(ps.N)) return false;
  const key = await scrypt(norm(password), Buffer.from(saltB64, 'base64'), expected.length, { ...ps, maxmem: maxmem(ps) });
  return timingSafeEqual(key, expected);
}

export function createPasswordHasher({ algorithm = 'argon2id', argon2: a2 = DEFAULT_ARGON2, scrypt: sc = DEFAULT_SCRYPT } = {}) {
  if (!['argon2id', 'scrypt'].includes(algorithm)) throw new Error(`unknown password algorithm ${algorithm}`);
  const argonOptions = { type: argon2.argon2id, ...a2 };

  const hash = (password) => (algorithm === 'argon2id' ? argon2.hash(norm(password), argonOptions) : scryptHash(password, sc));

  async function verify(password, stored) {
    if (typeof stored !== 'string') return false;
    if (stored.startsWith('$argon2')) return argon2.verify(stored, norm(password));
    if (stored.startsWith('scrypt$')) return scryptVerify(password, stored);
    return false;                                                   // unknown format: never "true"
  }

  function needsRehash(stored) {
    if (stored === null) return false;
    if (algorithm === 'argon2id') return !stored.startsWith('$argon2id$') || argon2.needsRehash(stored, argonOptions);
    return !stored.startsWith(`scrypt$${sc.N}$${sc.r}$${sc.p}$`);
  }

  // A real hash of a random password: verifying against it costs exactly as much as a real check,
  // so "no such user" and "wrong password" take the same time (user enumeration, 23.1 lab).
  let dummy = null;
  async function burnEqualTime(password) {
    dummy ??= await hash(randomBytes(16).toString('hex'));
    await verify(password, dummy);
    return false;
  }

  return { hash, verify, needsRehash, burnEqualTime, algorithm };
}

// NIST SP 800-63B: length over composition rules, and refuse known-breached passwords.
// A real deployment checks a breached-password corpus (e.g. a k-anonymity API); this list is a stand-in.
const COMMON = new Set(['password', 'password123', '123456789', '1234567890', 'qwertyuiop', 'iloveyou12', 'shopflow123', 'letmein123', 'passw0rd123']);
export function passwordProblem(password) {
  if (typeof password !== 'string') return 'password is required';
  if (password.length < 10) return 'at least 10 characters';
  if (password.length > 128) return 'at most 128 characters';
  if (COMMON.has(password.toLowerCase())) return 'this password is too common';
  return null;
}
