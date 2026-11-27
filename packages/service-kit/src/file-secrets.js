import { readFileSync } from 'node:fs';

/**
 * Part 31.5 — secrets as FILES. For every variable NAME_FILE=/path, read the file into NAME.
 *
 *   DATABASE_URL_FILE=/run/secrets/order_db_url   →   DATABASE_URL=<contents>
 *
 * Why files: an environment variable is visible in `docker inspect`, in /proc/<pid>/environ, in crash dumps
 * and in every child process; Docker/Compose secrets and Kubernetes Secret volumes are mounted as files
 * (tmpfs, readable only inside the container). Same convention as the official postgres/mysql images.
 * Rules: NAME and NAME_FILE together is an error (which one wins would be a surprise); one trailing newline
 * is removed (`echo secret > file`); the error never contains a secret, only the variable and the path.
 */
export function withFileSecrets(env = process.env, { readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const out = { ...env };
  for (const [key, path] of Object.entries(env)) {
    if (!key.endsWith('_FILE') || !path) continue;
    const name = key.slice(0, -'_FILE'.length);
    if (env[name] !== undefined) throw new Error(`Invalid configuration: both ${name} and ${key} are set — use one`);
    let value;
    try {
      value = readFile(path);
    } catch (err) {
      throw new Error(`Invalid configuration: ${key} points to ${path}, which cannot be read (${err.code ?? err.message})`);
    }
    out[name] = value.replace(/\r?\n$/, '');
    delete out[key];
  }
  return out;
}
