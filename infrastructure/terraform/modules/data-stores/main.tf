# Part 34.4 — ShopFlow's data stores as managed services in the data tier (ADR-007: never inside the cluster).
#
#   PostgreSQL "core"      order_db, inventory_db, payment_db  ADR-023: synchronous standby for money and stock
#                          production: RDS Multi-AZ DB cluster — a writer + two READABLE standbys in other AZs,
#                          commit waits for ONE of them (semi-synchronous) = ADR-023's "ANY 1 of two standbys"
#   PostgreSQL "standard"  auth_db, reporting_db                Multi-AZ instance (production), single (staging)
#   Amazon MQ (RabbitMQ)   commands, quorum queues (ADR-011)    3-node cluster across AZs (production)
#   Amazon MSK (Kafka)     events (ADR-001)                     3 brokers, one per AZ, TLS
#   ElastiCache (Redis)    cache + rate limits (ADR-006)        primary + replica, TLS + AUTH token
#
# Every store: own security group, reachable ONLY from the cluster security group, only on its port;
# encrypted at rest with this module's KMS key; encrypted in transit.

locals {
  tags         = merge(var.tags, { "shopflow:data-stores" = var.name })
  secret_path  = "shopflow/${var.environment}"
  pg_family    = "postgres${split(".", var.postgres_version)[0]}"
  core_is_ha   = var.ha
  store_ports  = { postgres = 5432, rabbitmq = 5671, kafka = 9094, redis = 6379 }
  pg_log_types = ["postgresql"]
}

# Part 37: the key policy = the default (account root → IAM policies) + — when backups are copied to the backup
# account — that account may use the key for the copy (AWS Backup cross-account copies of encrypted RDS snapshots).
data "aws_caller_identity" "current" {}

locals {
  data_key_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Sid       = "AccountRootThroughIam"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
      Action    = "kms:*"
      Resource  = "*"
      }], var.backup_account_id == null ? [] : [{
      Sid       = "BackupAccountCopies"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${var.backup_account_id}:root" }
      Action    = ["kms:Decrypt", "kms:DescribeKey", "kms:CreateGrant", "kms:ReEncrypt*", "kms:GenerateDataKey*"]
      Resource  = "*"
    }])
  })
}

resource "aws_kms_key" "data" {
  description             = "${var.name}: data stores at rest, their secrets"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = local.data_key_policy
  tags                    = local.tags
}

resource "aws_kms_alias" "data" {
  name          = "alias/${var.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

# ------------------------------------------------------------------------------------------------ network
resource "aws_security_group" "store" {
  for_each    = local.store_ports
  name        = "${var.name}-${each.key}"
  description = "${each.key}: only from the EKS cluster security group, port ${each.value}"
  vpc_id      = var.vpc_id
  tags        = merge(local.tags, { Name = "${var.name}-${each.key}" })
  # no egress rules: Terraform removes AWS's default allow-all egress from groups it creates
}

resource "aws_vpc_security_group_ingress_rule" "from_cluster" {
  for_each                     = local.store_ports
  security_group_id            = aws_security_group.store[each.key].id
  description                  = "from EKS nodes and pods"
  referenced_security_group_id = var.client_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
}

resource "aws_db_subnet_group" "this" {
  name       = var.name
  subnet_ids = var.data_subnet_ids
  tags       = local.tags
}

resource "aws_elasticache_subnet_group" "this" {
  name       = var.name
  subnet_ids = var.data_subnet_ids
  tags       = local.tags
}

# ------------------------------------------------------------------------------------------------ PostgreSQL
locals {
  pg_parameters = {
    "rds.force_ssl"              = { value = "1", apply = "immediate" }                       # no plain-text connections
    "shared_preload_libraries"   = { value = "pg_stat_statements", apply = "pending-reboot" } # ADR-023 §4
    "log_min_duration_statement" = { value = "1000", apply = "immediate" }                    # log statements ≥ 1 s
    "log_lock_waits"             = { value = "1", apply = "immediate" }
  }
}

resource "aws_rds_cluster_parameter_group" "core" {
  count  = local.core_is_ha ? 1 : 0
  name   = "${var.name}-core"
  family = local.pg_family
  dynamic "parameter" {
    for_each = local.pg_parameters
    content {
      name         = parameter.key
      value        = parameter.value.value
      apply_method = parameter.value.apply
    }
  }
  tags = local.tags
}

resource "aws_db_parameter_group" "instance" {
  name   = "${var.name}-instance"
  family = local.pg_family
  dynamic "parameter" {
    for_each = local.pg_parameters
    content {
      name         = parameter.key
      value        = parameter.value.value
      apply_method = parameter.value.apply
    }
  }
  tags = local.tags
}

# production: Multi-AZ DB cluster (writer + 2 readable standbys, semi-synchronous)
resource "aws_rds_cluster" "core" {
  #checkov:skip=CKV_AWS_162:password auth from Secrets Manager (ADR-030); IAM auth tokens expire every 15 min and limit new connections per second
  #checkov:skip=CKV_AWS_118:Performance Insights + CloudWatch metrics; enhanced monitoring (OS metrics) when a trigger needs it
  #checkov:skip=CKV2_AWS_27:slow statements are logged (log_min_duration_statement=1000); logging every statement would cost more than it tells
  #checkov:skip=CKV2_AWS_8:automated backups + PITR 14 days (ADR-023); AWS Backup cross-account copies are the DR plan (Part 37)
  count                           = local.core_is_ha ? 1 : 0
  cluster_identifier              = "${var.name}-core"
  engine                          = "postgres"
  engine_version                  = var.postgres_version
  engine_lifecycle_support        = "open-source-rds-extended-support-disabled" # upgrade in time, no surcharge
  db_cluster_instance_class       = var.postgres_core_instance_class
  storage_type                    = "gp3"
  allocated_storage               = var.postgres_core_storage_gib
  db_subnet_group_name            = aws_db_subnet_group.this.name
  vpc_security_group_ids          = [aws_security_group.store["postgres"].id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.core[0].name
  master_username                 = "shopflow_admin"
  manage_master_user_password     = true # RDS keeps it in Secrets Manager and rotates it; never in state
  master_user_secret_kms_key_id   = aws_kms_key.data.arn
  storage_encrypted               = true
  kms_key_id                      = aws_kms_key.data.arn
  backup_retention_period         = var.backup_retention_days # PITR window (ADR-023: 14 days)
  preferred_backup_window         = "01:00-02:00"
  preferred_maintenance_window    = "sun:02:30-sun:03:30"
  copy_tags_to_snapshot           = true
  deletion_protection             = var.deletion_protection
  skip_final_snapshot             = false
  final_snapshot_identifier       = "${var.name}-core-final"
  enabled_cloudwatch_logs_exports = local.pg_log_types
  performance_insights_enabled    = true
  performance_insights_kms_key_id = aws_kms_key.data.arn
  auto_minor_version_upgrade      = true
  tags                            = merge(local.tags, { "shopflow:databases" = "order,inventory,payment" })
}

# staging: one instance, same engine and parameters
resource "aws_db_instance" "core" {
  #checkov:skip=CKV_AWS_161:password auth from Secrets Manager (ADR-030); IAM auth tokens expire every 15 min and limit new connections per second
  #checkov:skip=CKV_AWS_118:Performance Insights + CloudWatch metrics; enhanced monitoring (OS metrics) when a trigger needs it
  #checkov:skip=CKV_AWS_157:this instance exists only in staging (ha = false); production uses the Multi-AZ DB cluster
  #checkov:skip=CKV_AWS_353:staging only
  count                           = local.core_is_ha ? 0 : 1
  identifier                      = "${var.name}-core"
  engine                          = "postgres"
  engine_version                  = var.postgres_version
  engine_lifecycle_support        = "open-source-rds-extended-support-disabled"
  instance_class                  = var.postgres_small_instance_class
  storage_type                    = "gp3"
  allocated_storage               = 50
  max_allocated_storage           = 200
  multi_az                        = false
  db_subnet_group_name            = aws_db_subnet_group.this.name
  vpc_security_group_ids          = [aws_security_group.store["postgres"].id]
  parameter_group_name            = aws_db_parameter_group.instance.name
  username                        = "shopflow_admin"
  manage_master_user_password     = true
  master_user_secret_kms_key_id   = aws_kms_key.data.arn
  storage_encrypted               = true
  kms_key_id                      = aws_kms_key.data.arn
  backup_retention_period         = var.backup_retention_days
  deletion_protection             = var.deletion_protection
  skip_final_snapshot             = false
  final_snapshot_identifier       = "${var.name}-core-final"
  enabled_cloudwatch_logs_exports = local.pg_log_types
  auto_minor_version_upgrade      = true
  copy_tags_to_snapshot           = true
  tags                            = merge(local.tags, { "shopflow:databases" = "order,inventory,payment" })
}

# auth and reporting: Multi-AZ INSTANCE in production (one standby, not readable)
resource "aws_db_instance" "standard" {
  #checkov:skip=CKV_AWS_161:password auth from Secrets Manager (ADR-030); IAM auth tokens expire every 15 min and limit new connections per second
  #checkov:skip=CKV_AWS_118:Performance Insights + CloudWatch metrics; enhanced monitoring (OS metrics) when a trigger needs it
  identifier                      = "${var.name}-standard"
  engine                          = "postgres"
  engine_version                  = var.postgres_version
  engine_lifecycle_support        = "open-source-rds-extended-support-disabled"
  instance_class                  = var.ha ? var.postgres_standard_instance_class : var.postgres_small_instance_class
  storage_type                    = "gp3"
  allocated_storage               = 50
  max_allocated_storage           = 500
  multi_az                        = var.ha
  db_subnet_group_name            = aws_db_subnet_group.this.name
  vpc_security_group_ids          = [aws_security_group.store["postgres"].id]
  parameter_group_name            = aws_db_parameter_group.instance.name
  username                        = "shopflow_admin"
  manage_master_user_password     = true
  master_user_secret_kms_key_id   = aws_kms_key.data.arn
  storage_encrypted               = true
  kms_key_id                      = aws_kms_key.data.arn
  backup_retention_period         = var.backup_retention_days
  deletion_protection             = var.deletion_protection
  skip_final_snapshot             = false
  final_snapshot_identifier       = "${var.name}-standard-final"
  enabled_cloudwatch_logs_exports = local.pg_log_types
  performance_insights_enabled    = var.ha
  performance_insights_kms_key_id = var.ha ? aws_kms_key.data.arn : null
  auto_minor_version_upgrade      = true
  copy_tags_to_snapshot           = true
  tags                            = merge(local.tags, { "shopflow:databases" = "auth,reporting" })
}

# ------------------------------------------------------------------------------------------------ Kafka (MSK)
resource "aws_msk_configuration" "this" {
  name           = var.name
  kafka_versions = [var.kafka_version]
  # the settings Parts 11–12 assumed: no accidental topics, 3 replicas, acks=all survives one broker
  server_properties = <<-EOT
    auto.create.topics.enable=false
    default.replication.factor=3
    min.insync.replicas=2
    unclean.leader.election.enable=false
  EOT
}

resource "aws_cloudwatch_log_group" "msk" {
  #checkov:skip=CKV_AWS_158:CloudWatch Logs default encryption is enough for broker logs
  #checkov:skip=CKV_AWS_338:broker logs: 30 days are enough for operations
  name              = "/shopflow/${var.name}/msk"
  retention_in_days = 30
  tags              = local.tags
}

resource "aws_msk_cluster" "this" {
  cluster_name           = var.name
  kafka_version          = var.kafka_version
  number_of_broker_nodes = length(var.data_subnet_ids) # one broker per AZ

  broker_node_group_info {
    instance_type   = var.kafka_instance_type
    client_subnets  = var.data_subnet_ids
    security_groups = [aws_security_group.store["kafka"].id]
    storage_info {
      ebs_storage_info {
        volume_size = var.kafka_storage_gib
      }
    }
  }

  configuration_info {
    arn      = aws_msk_configuration.this.arn
    revision = aws_msk_configuration.this.latest_revision
  }

  encryption_info {
    encryption_at_rest_kms_key_arn = aws_kms_key.data.arn
    encryption_in_transit {
      client_broker = "TLS" # port 9094; plain-text listeners are off
      in_cluster    = true
    }
  }

  # ⚠️ TLS encrypts, but does not authenticate clients: the security group is the only gate (ADR-030).
  client_authentication {
    unauthenticated = true
  }

  logging_info {
    broker_logs {
      cloudwatch_logs {
        enabled   = true
        log_group = aws_cloudwatch_log_group.msk.name
      }
    }
  }

  tags = local.tags
}

# ------------------------------------------------------------------------------------------------ RabbitMQ (Amazon MQ)
# The broker's admin password: Amazon MQ has no write-only argument, so it IS in the state (sensitive). The
# state bucket is encrypted and access-controlled (bootstrap/); the password is changed in the broker after
# creation and the services use their own users (runbook) — Terraform ignores the user block afterwards.
data "aws_secretsmanager_random_password" "mq_admin" {
  password_length     = 32
  exclude_punctuation = true
}

resource "aws_mq_broker" "this" {
  broker_name                = var.name
  engine_type                = "RabbitMQ"
  engine_version             = var.rabbitmq_version
  auto_minor_version_upgrade = true
  host_instance_type         = var.mq_instance_type
  deployment_mode            = var.ha ? "CLUSTER_MULTI_AZ" : "SINGLE_INSTANCE"
  subnet_ids                 = var.ha ? var.data_subnet_ids : [var.data_subnet_ids[0]]
  security_groups            = [aws_security_group.store["rabbitmq"].id]
  publicly_accessible        = false

  encryption_options {
    use_aws_owned_key = false
    kms_key_id        = aws_kms_key.data.arn
  }

  logs {
    general = true
  }

  user {
    username = "shopflow_admin"
    password = data.aws_secretsmanager_random_password.mq_admin.random_password
  }

  lifecycle {
    ignore_changes = [user] # a new random value each plan; the first one is used once, then rotated by hand
  }
  tags = local.tags
}

# ------------------------------------------------------------------------------------------------ Redis (ElastiCache)
# The AUTH token never touches the state: the caller generates it EPHEMERALLY (environments/*: an ephemeral
# aws_secretsmanager_random_password) and this module writes it write-only into ElastiCache and Secrets Manager
# in the same run. Bump redis_auth_version to write a new one (rotation).
resource "aws_secretsmanager_secret" "redis_auth" {
  #checkov:skip=CKV2_AWS_57:rotated by bumping redis_auth_version (writes ElastiCache and the secret in one apply); no rotation Lambda
  name        = "${local.secret_path}/redis-auth"
  description = "ElastiCache AUTH token (ShopFlow ${var.environment})"
  kms_key_id  = aws_kms_key.data.arn
  tags        = local.tags
}

resource "aws_secretsmanager_secret_version" "redis_auth" {
  secret_id                = aws_secretsmanager_secret.redis_auth.id
  secret_string_wo         = var.redis_auth_token
  secret_string_wo_version = var.redis_auth_version
}

resource "aws_elasticache_replication_group" "this" {
  #checkov:skip=CKV_AWS_31:transit encryption is on and the AUTH token is set write-only (auth_token_wo), which the check does not recognise
  replication_group_id       = var.name
  description                = "ShopFlow ${var.environment}: cache + rate limits (ADR-006, fail-open)"
  engine                     = "redis"
  engine_version             = var.redis_version
  node_type                  = var.redis_node_type
  num_cache_clusters         = var.ha ? 2 : 1
  automatic_failover_enabled = var.ha
  multi_az_enabled           = var.ha
  subnet_group_name          = aws_elasticache_subnet_group.this.name
  security_group_ids         = [aws_security_group.store["redis"].id]
  at_rest_encryption_enabled = true
  kms_key_id                 = aws_kms_key.data.arn
  transit_encryption_enabled = true # clients use rediss://
  auth_token_wo              = var.redis_auth_token
  auth_token_wo_version      = var.redis_auth_version
  snapshot_retention_limit   = 0 # a cache: nothing to restore (ADR-006)
  auto_minor_version_upgrade = true
  maintenance_window         = "sun:03:30-sun:04:30"
  tags                       = local.tags
}
