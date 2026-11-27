# kafka-test-cluster (optional)

A 3-broker **Kafka-protocol** cluster in one process, built from
[`franz-go/pkg/kfake`](https://github.com/twmb/franz-go/tree/master/pkg/kfake). It is what the book's
build environment used to run the Kafka tests, because Docker images could not be pulled there.

```bash
cd tools/kafka-test-cluster
go mod tidy && go build -o kafka-test-cluster .
./kafka-test-cluster            # listens on 127.0.0.1:9092, :9093, :9094
KAFKA_BROKERS=127.0.0.1:9092,127.0.0.1:9093,127.0.0.1:9094 npm test
```

**It is not Apache Kafka.** It speaks the protocol (produce, fetch, consumer groups, offsets,
idempotent producer, admin) and is excellent for client tests, but it does not reproduce broker
replication, disk, ISR shrinking on failure, or performance. For those, use the compose Kafka
(`infrastructure/docker/compose.yaml`) or the 3-node file `compose.kafka-cluster.yaml`.

The pinned kfake commit requires Go 1.24 (newer commits need Go ≥ 1.25).
