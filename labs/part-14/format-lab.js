#!/usr/bin/env node
/**
 * Part 14 lab — JSON vs Avro vs Protobuf for ONE real ShopFlow event (OrderCreated, built by
 * order-service's own code), measured on this machine:
 *
 *   1. size of one message (with the 5–6 byte schema-id prefix a registry adds to Avro/Protobuf)
 *   2. size of a 1 000-message batch after gzip (Kafka compresses BATCHES, not single records)
 *   3. encode + decode speed
 *   4. evolution: what each format does when writer and reader disagree
 *
 *   node labs/part-14/format-lab.js
 *
 * No broker needed. Numbers are from one laptop-class container; compare RATIOS, not absolutes.
 */
import { gzipSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import avro from 'avsc';
import protobuf from 'protobufjs';
import { orderCreatedEvent } from '../../services/order-service/test/contract/fixtures.js';

const event = orderCreatedEvent();

// ---------------------------------------------------------------- schemas
const Line = {
  type: 'record', name: 'OrderLine', fields: [
    { name: 'sku', type: 'string' }, { name: 'productName', type: 'string' },
    { name: 'unitPrice', type: 'long' }, { name: 'currency', type: 'string' }, { name: 'quantity', type: 'int' },
  ],
};
const avroV1 = {
  type: 'record', name: 'OrderCreated', namespace: 'shopflow.order', fields: [
    { name: 'eventId', type: 'string' }, { name: 'eventType', type: 'string' }, { name: 'eventVersion', type: 'int' },
    { name: 'occurredAt', type: 'string' }, { name: 'producer', type: 'string' }, { name: 'aggregateType', type: 'string' },
    { name: 'aggregateId', type: 'string' }, { name: 'correlationId', type: 'string' }, { name: 'causationId', type: 'string' },
    { name: 'payload', type: { type: 'record', name: 'OrderCreatedPayload', fields: [
      { name: 'orderId', type: 'string' }, { name: 'customerId', type: 'string' }, { name: 'currency', type: 'string' },
      { name: 'totalAmount', type: 'long' }, { name: 'lines', type: { type: 'array', items: Line } },
    ] } },
  ],
};
const Avro = avro.Type.forSchema(avroV1);

const proto = protobuf.parse(`
  syntax = "proto3";
  package shopflow.order;
  message OrderLine { string sku = 1; string product_name = 2; int64 unit_price = 3; string currency = 4; int32 quantity = 5; }
  message OrderCreatedPayload { string order_id = 1; string customer_id = 2; string currency = 3; int64 total_amount = 4; repeated OrderLine lines = 5; }
  message OrderCreated {
    string event_id = 1; string event_type = 2; int32 event_version = 3; string occurred_at = 4; string producer = 5;
    string aggregate_type = 6; string aggregate_id = 7; string correlation_id = 8; string causation_id = 9;
    OrderCreatedPayload payload = 10;
  }`, { keepCase: false }).root;
const Proto = proto.lookupType('shopflow.order.OrderCreated');

const codecs = {
  JSON: { encode: (e) => Buffer.from(JSON.stringify(e)), decode: (b) => JSON.parse(b), prefix: 0 },
  Avro: { encode: (e) => Avro.toBuffer(e), decode: (b) => Avro.fromBuffer(b), prefix: 5 },        // magic + 4-byte id
  Protobuf: { encode: (e) => Proto.encode(e).finish(), decode: (b) => Proto.toObject(Proto.decode(b), { longs: Number }), prefix: 6 }, // + message index
};

// sanity: every codec round-trips the real event
for (const [name, c] of Object.entries(codecs)) {
  const back = c.decode(c.encode(event));
  if (back.payload.totalAmount !== 4897 || back.payload.lines.length !== 2) throw new Error(`${name} round-trip failed`);
}

// ---------------------------------------------------------------- 1 + 2: size
const batch = (c) => {
  const parts = [];
  for (let i = 0; i < 1000; i += 1) {
    const e = structuredClone(event);
    e.eventId = `0192f1c4-8a2e-7b3c-9d10-${String(i).padStart(12, '0')}`;
    e.aggregateId = e.payload.orderId = `ord_${100000 + i}`;
    e.payload.customerId = `usr_${i % 300}`;
    e.payload.totalAmount = 1000 + ((i * 37) % 9000);
    parts.push(Buffer.alloc(c.prefix, 1), c.encode(e));   // the schema-id prefix is part of every record
  }
  return gzipSync(Buffer.concat(parts));
};
const sizes = {};
for (const [name, c] of Object.entries(codecs)) {
  sizes[name] = { one: c.encode(event).length + c.prefix, batch: batch(c).length };
}

// ---------------------------------------------------------------- 3: speed
const N = 100_000;
const opsPerSec = (fn) => {
  for (let i = 0; i < 5_000; i += 1) fn();                 // warm-up (JIT)
  const t = performance.now();
  for (let i = 0; i < N; i += 1) fn();
  return Math.round(N / ((performance.now() - t) / 1000));
};
const speed = {};
for (const [name, c] of Object.entries(codecs)) {
  const bytes = c.encode(event);
  speed[name] = { encode: opsPerSec(() => c.encode(event)), decode: opsPerSec(() => c.decode(bytes)) };
}

console.log('\n1–3. OrderCreated (2 lines), one message / 1 000-message batch gzip / ops per second');
console.table(Object.fromEntries(Object.keys(codecs).map((n) => [n, {
  'bytes (1 msg)': sizes[n].one,
  'vs JSON': `${Math.round((sizes[n].one / sizes.JSON.one) * 100)}%`,
  'gzip batch bytes/msg': Math.round(sizes[n].batch / 1000),
  'encode ops/s': speed[n].encode.toLocaleString('en'),
  'decode ops/s': speed[n].decode.toLocaleString('en'),
}])));

// ---------------------------------------------------------------- 4: evolution
const results = [];
const check = (format, scenario, fn) => {
  try { results.push({ format, scenario, outcome: fn() }); } catch (err) { results.push({ format, scenario, outcome: `ERROR: ${err.message.split('\n')[0].slice(0, 90)}` }); }
};
const withPayloadField = (schema, field) => {
  const s = structuredClone(schema);
  s.fields.find((f) => f.name === 'payload').type.fields.push(field);
  return s;
};

// Avro: the reader needs the WRITER's schema to decode at all — that is why a registry is mandatory.
const AvroV2 = avro.Type.forSchema(withPayloadField(avroV1, { name: 'salesChannel', type: 'string', default: 'web' }));
const AvroV2NoDefault = avro.Type.forSchema(withPayloadField(avroV1, { name: 'salesChannel', type: 'string' }));
const v1Bytes = Avro.toBuffer(event);
const v2Bytes = AvroV2.toBuffer({ ...event, payload: { ...event.payload, salesChannel: 'app' } });

check('Avro', 'v2 reader (new field WITH default) reads v1 data', () =>
  `salesChannel = "${AvroV2.fromBuffer(v1Bytes, AvroV2.createResolver(Avro)).payload.salesChannel}" (default filled in)`);
check('Avro', 'v2 reader (new field WITHOUT default) reads v1 data', () => {
  AvroV2NoDefault.createResolver(Avro);
  return 'resolved?!';
});
check('Avro', 'v1 reader reads v2 data (with resolver)', () =>
  `totalAmount = ${Avro.fromBuffer(v2Bytes, Avro.createResolver(AvroV2)).payload.totalAmount}, salesChannel dropped`);
check('Avro', 'v1 reader reads v2 data WITHOUT the writer schema', () => {
  const out = Avro.fromBuffer(v2Bytes);
  return `decoded: totalAmount = ${out.payload.totalAmount}`;
});

// Protobuf: field NUMBERS are the contract; names can change, numbers and types cannot.
const protoV2 = protobuf.parse(`
  syntax = "proto3";
  message OrderLine { string sku = 1; string product_name = 2; int64 unit_price = 3; string currency = 4; int32 quantity = 5; }
  message OrderCreatedPayload { string order_id = 1; string customer_id = 2; string currency = 3; int64 total_amount = 4; repeated OrderLine lines = 5;
    string sales_channel = 6; }
  message OrderCreated { string event_id = 1; OrderCreatedPayload payload = 10; }`).root.lookupType('OrderCreated');
const protoTypeChanged = protobuf.parse(`
  syntax = "proto3";
  message P { string order_id = 1; string customer_id = 2; string currency = 3; string total_amount = 4; }
  message OrderCreated { P payload = 10; }`).root.lookupType('OrderCreated');
const pV1 = Proto.encode(event).finish();
const pV2 = protoV2.encode({ eventId: 'x', payload: { ...event.payload, salesChannel: 'app' } }).finish();

check('Protobuf', 'v2 reader (new field 6) reads v1 data', () => {
  const p = protoV2.decode(pV1).payload;
  return `salesChannel = "${p.salesChannel}" — absent and "" are indistinguishable`;
});
check('Protobuf', 'v1 reader reads v2 data', () =>
  `totalAmount = ${Number(Proto.decode(pV2).payload.totalAmount)}, unknown field 6 skipped`);
check('Protobuf', 'reader changed field 4 int64 → string', () => {
  const p = protoTypeChanged.decode(pV1).payload;
  return `totalAmount = ${JSON.stringify(p.totalAmount)}`;
});

// JSON: no schema on the wire; the tolerant reader (Part 14.1) is the only protection.
check('JSON', 'tolerant v1 reader reads v2 data', () => {
  const p = JSON.parse(JSON.stringify({ ...event.payload, salesChannel: 'app' }));
  return `totalAmount = ${p.totalAmount}, extra field ignored`;
});
check('JSON', 'v2 reader reads v1 data (field missing)', () => {
  const p = JSON.parse(JSON.stringify(event.payload));
  return `salesChannel = ${p.salesChannel} → reader must default it (p.salesChannel ?? 'web')`;
});

console.log('\n4. Evolution — writer and reader disagree');
console.table(results);
