// Part 34 — Kafka over TLS (Amazon MSK's 9094 listener). The unit test always runs; the integration test needs a
// TLS Kafka-protocol cluster and its CA:
//   KAFKA_TLS_BROKERS=localhost:9192 KAFKA_TLS_CA_FILE=/path/ca.crt KAFKA_TLS_WRONG_CA_FILE=/path/other-ca.crt npm test -w @shopflow/messaging
// In the book's build environment: tools/kafka-test-cluster with TLS_CERT/TLS_KEY (labs/part-34/kafka-tls-lab.sh).
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createKafka, kafkaTlsConfig } from '../src/index.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const BROKERS = process.env.KAFKA_TLS_BROKERS?.split(',');
const CA = process.env.KAFKA_TLS_CA_FILE;
const WRONG_CA = process.env.KAFKA_TLS_WRONG_CA_FILE;

describe('kafkaTlsConfig', () => {
  it('adds nothing without TLS (lab, compose)', () => {
    expect(kafkaTlsConfig()).toEqual({});
    expect(kafkaTlsConfig({ tls: false, tlsCaFile: '/x' })).toEqual({});
  });
  it('switches librdkafka to SSL and verifies the broker name', () => {
    expect(kafkaTlsConfig({ tls: true })).toEqual({
      'security.protocol': 'ssl', 'ssl.ca.location': 'probe', 'ssl.endpoint.identification.algorithm': 'https',
    });
    expect(kafkaTlsConfig({ tls: true, tlsCaFile: '/etc/ca.pem' })['ssl.ca.location']).toBe('/etc/ca.pem');
  });
});

/** connect an admin client and list topics, or fail within `ms` */
async function listTopics(options, ms = 8_000) {
  const admin = createKafka({ brokers: BROKERS, clientId: `tls-test-${randomUUID().slice(0, 8)}`, logger: silent, ...options }).admin();
  const timer = new Promise((_, reject) => { setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms).unref(); });
  try {
    await Promise.race([admin.connect(), timer]);
    return await Promise.race([admin.listTopics(), timer]);
  } finally {
    await admin.disconnect().catch(() => {});
  }
}

describe.skipIf(!BROKERS || !CA)('Kafka over TLS (needs KAFKA_TLS_BROKERS and KAFKA_TLS_CA_FILE)', () => {
  it('produces and consumes over TLS, the broker certificate verified', async () => {
    const kafka = createKafka({ brokers: BROKERS, clientId: 'tls-test', logger: silent, tls: true, tlsCaFile: CA });
    const topic = `tls-test-${randomUUID().slice(0, 8)}`;
    const admin = kafka.admin();
    await admin.connect();
    await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 3 }] });
    await admin.disconnect();

    const producer = kafka.producer({ kafkaJS: { acks: -1 } });
    await producer.connect();
    await producer.send({ topic, messages: [{ key: 'k', value: 'over TLS' }] });
    await producer.disconnect();

    const consumer = kafka.consumer({ kafkaJS: { groupId: `g-${topic}`, fromBeginning: true } });
    await consumer.connect();
    await consumer.subscribe({ topic });
    const received = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('nothing received')), 20_000);
      consumer.run({ eachMessage: async ({ message }) => { clearTimeout(t); resolve(message.value.toString()); } });
    });
    await consumer.disconnect();
    expect(received).toBe('over TLS');
  }, 40_000);

  it('a plain-text client gets nowhere on the TLS port', async () => {
    await expect(listTopics({ tls: false })).rejects.toThrow();
  }, 20_000);

  it.skipIf(!WRONG_CA)('a client that does not trust the broker\'s CA refuses to talk', async () => {
    await expect(listTopics({ tls: true, tlsCaFile: WRONG_CA })).rejects.toThrow();
  }, 20_000);
});
