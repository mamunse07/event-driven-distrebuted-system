# Part 34 — the contract between Terraform and Kubernetes: STABLE names in a private hosted zone.
# The manifests (Git) say postgres.production.shopflow.internal; Terraform decides what that name points to.
# Replace a database, a broker or a cache → change a record here, not the manifests (ADR-030).

resource "aws_route53_zone" "internal" {
  name    = "${var.environment}.shopflow.internal"
  comment = "ShopFlow ${var.environment}: stable names for managed services"
  vpc {
    vpc_id = var.vpc_id
  }
  tags = var.tags
}

locals {
  # for_each KEYS must be known at plan time: the broker COUNT is (one per AZ), the host names are not
  # (MSK assigns them on create). Found by the first real plan — the mock tests could not see it (34.5).
  kafka = { for i in range(var.kafka_broker_count) : "kafka-${i + 1}" => split(":", var.kafka_brokers[i])[0] }
  records = merge(
    {
      "postgres"          = var.postgres_core_writer
      "postgres-ro"       = var.postgres_core_reader
      "postgres-standard" = var.postgres_standard
      "rabbitmq"          = var.rabbitmq_host
      "redis"             = var.redis_primary
      "kafka"             = local.kafka["kafka-1"] # tools; services list all three (KAFKA_BROKERS)
    },
    local.kafka,
  )
}

resource "aws_route53_record" "service" {
  for_each = local.records
  zone_id  = aws_route53_zone.internal.zone_id
  name     = "${each.key}.${aws_route53_zone.internal.name}"
  type     = "CNAME"
  ttl      = 60 # a failover or replacement is visible within a minute
  records  = [each.value]
}
