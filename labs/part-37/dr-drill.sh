#!/usr/bin/env bash
# Part 37.6 — a lab DR drill: runs the scenario labs, records them in docs/dr/drills.json (environment "lab"),
# and runs the DR check. A lab drill proves a MECHANISM; staging/production GameDays prove TIMES (runbook dr-gameday).
#   ADMIN_DATABASE_URL=… KAFKA_BROKERS=… KAFKA_CLUSTER_BIN=… labs/part-37/dr-drill.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT

echo "== drill 1: restore one service's database (runbook dr-restore-service-db, steps 2 and 4–6)"
node labs/part-37/restore-service-lab.js --json "$W/restore.json"
echo
echo "== drill 2: a Kafka broker lost, then a leader election (runbook dr-kafka-broker-loss)"
node labs/part-37/kafka-broker-loss-lab.js --json "$W/kafka.json"
echo

node --input-type=module - "$W" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const w = process.argv[2];
const file = 'docs/dr/drills.json';
const doc = JSON.parse(readFileSync(file, 'utf8'));
const today = new Date().toISOString().slice(0, 10);
const r = JSON.parse(readFileSync(`${w}/restore.json`, 'utf8')).summary;
const k = JSON.parse(readFileSync(`${w}/kafka.json`, 'utf8'));
const entries = [
  { id: 'part37-restore-service', date: today, environment: 'lab', scenario: 'corrupt', stores: ['order_db'],
    result: r.lost > 0 && r.recovered === r.rebuildable && r.behindAfter === r.behind ? 'pass' : 'fail',
    source: 'labs/part-37/restore-service-lab.js',
    measured: { restoreMs: r.restoreMs, eventLogReadMs: r.readMs, lost: r.lost, rebuilt: r.recovered, addressMissing: r.addressMissing, sagasBehind: r.behind, withoutEventLog: r.withoutEventLog },
    notes: 'order_db restored to T while payment_db and inventory_db kept running; reconcile + roll forward from OrderCreated' },
  { id: 'part37-kafka-broker-loss', date: today, environment: 'lab', scenario: 'az', stores: ['kafka'],
    result: k.missing === 0 && k.acknowledged === k.events ? 'pass' : 'fail',
    source: 'labs/part-37/kafka-broker-loss-lab.js',
    measured: { events: k.events, missing: k.missing, duplicates: k.duplicates, failedAttempts: k.failedAttempts, p99AckMs: k.p99AckMs, maxAckMs: k.maxAckMs },
    notes: 'kfake: leadership moves, no real replication (see the lab header)' },
];
doc.drills = [...doc.drills.filter((d) => !entries.some((e) => e.id === d.id)), ...entries];
writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
for (const e of entries) console.log(`recorded ${e.id}: ${e.result} ${JSON.stringify(e.measured)}`);
JS
echo
echo "== npm run check:dr"
node tools/check-dr.js
