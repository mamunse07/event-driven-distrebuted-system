#!/usr/bin/env node
// Part 39 — writes labs/part-39/packs/<id>.md from the failure-lab runs (RUNS_DIR: their --json and --logs files).
//   RUNS_DIR=/tmp/claude-0/runs38 node labs/part-39/make-packs.js
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import YAML from 'yaml';
import { buildPack } from '../../tools/incident/pack.js';

const RUNS = process.env.RUNS_DIR ?? 'runs';
const { incidents } = YAML.parse(readFileSync(new URL('./incidents.yaml', import.meta.url), 'utf8'));
for (const inc of incidents) {
  const run = JSON.parse(readFileSync(`${RUNS}/${inc.run}.json`, 'utf8'));
  const log = `${RUNS}/${inc.run}.log`;
  const logLines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const md = `**Incident ${inc.id} — ${inc.title}** (pack: \`labs/part-39/packs/${inc.id}.md\`)\n\n${buildPack({ run, logLines, ticket: inc.ticket, signals: inc.signals ?? [], grep: inc.grep, until: inc.until ?? Infinity })}\n`;
  writeFileSync(new URL(`./packs/${inc.id}.md`, import.meta.url), md);
  console.log(`${inc.id}  ${inc.title}  (${logLines.length} log lines)`);
}
