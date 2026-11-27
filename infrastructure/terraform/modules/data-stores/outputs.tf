# Host names only — the Route 53 private zone (modules/dns) turns them into the stable names the
# Kubernetes manifests use (postgres.<env>.shopflow.internal, …).

output "postgres_core_writer" {
  value = var.ha ? aws_rds_cluster.core[0].endpoint : aws_db_instance.core[0].address
}

output "postgres_core_reader" {
  description = "readable standbys (ADR-023 §5: only reads that tolerate staleness, or with an LSN token)"
  value       = var.ha ? aws_rds_cluster.core[0].reader_endpoint : aws_db_instance.core[0].address
}

output "postgres_standard" { value = aws_db_instance.standard.address }

output "postgres_master_secret_arns" {
  description = "RDS-managed master credentials (rotated by RDS) — for the database bootstrap runbook only"
  value = {
    core     = var.ha ? aws_rds_cluster.core[0].master_user_secret[0].secret_arn : aws_db_instance.core[0].master_user_secret[0].secret_arn
    standard = aws_db_instance.standard.master_user_secret[0].secret_arn
  }
}

output "rabbitmq_host" {
  # endpoints look like amqps://b-1234.mq.eu-central-1.amazonaws.com:5671
  value = regex("^amqps://([^:]+):", aws_mq_broker.this.instances[0].endpoints[0])[0]
}

output "kafka_brokers_tls" {
  description = "host:9094 of every broker"
  value       = split(",", aws_msk_cluster.this.bootstrap_brokers_tls)
}

output "redis_primary" { value = aws_elasticache_replication_group.this.primary_endpoint_address }
output "redis_auth_secret_arn" { value = aws_secretsmanager_secret.redis_auth.arn }

output "kms_key_arn" { value = aws_kms_key.data.arn }
output "security_group_ids" { value = { for k, sg in aws_security_group.store : k => sg.id } }
output "ports" {
  description = "store → TCP port (must equal the production NetworkPolicy's egress ports)"
  value       = local.store_ports
}

output "postgres_backup_arns" {
  description = "Part 37: what AWS Backup protects"
  value       = concat(var.ha ? [aws_rds_cluster.core[0].arn] : [aws_db_instance.core[0].arn], [aws_db_instance.standard.arn])
}
