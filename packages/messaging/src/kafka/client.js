import kafkaJs from '@confluentinc/kafka-javascript';

const { Kafka, logLevel } = kafkaJs.KafkaJS;

/**
 * One Kafka client per process. @confluentinc/kafka-javascript wraps librdkafka (C) and offers a
 * KafkaJS-compatible API (`kafkaJS: {...}`); librdkafka properties go at the top level of each config.
 * Its logs are routed into our pino logger instead of the console.
 */
export function createKafka({ brokers, clientId, logger = console, level = 'warn', tls = false, tlsCaFile }) {
  const toPino = {
    info: (message, extra) => logger.info({ kafka: extra }, message),
    warn: (message, extra) => logger.warn({ kafka: extra }, message),
    error: (message, extra) => logger.error({ kafka: extra }, message),
    debug: (message, extra) => logger.debug?.({ kafka: extra }, message),
    namespace() { return this; },
    setLogLevel() {},
  };
  return new Kafka({
    ...kafkaTlsConfig({ tls, tlsCaFile }),
    kafkaJS: {
      brokers,
      clientId,
      logger: toPino,
      logLevel: { error: logLevel.ERROR, warn: logLevel.WARN, info: logLevel.INFO }[level] ?? logLevel.WARN,
    },
  });
}

/**
 * Part 34: Amazon MSK's TLS listener (9094) — encryption in transit, the broker's certificate verified.
 * librdkafka properties (top level). The prebuilt librdkafka carries its own OpenSSL, which does not know the
 * operating system's CA store by default: 'probe' makes it look in the usual locations; a file overrides that
 * (lab: the test CA; MSK: not needed — its certificates chain to a public root in the system store).
 */
export function kafkaTlsConfig({ tls = false, tlsCaFile } = {}) {
  if (!tls) return {};
  return {
    'security.protocol': 'ssl',
    'ssl.ca.location': tlsCaFile ?? 'probe',
    'ssl.endpoint.identification.algorithm': 'https',          // the certificate must name the broker we dialled
  };
}
