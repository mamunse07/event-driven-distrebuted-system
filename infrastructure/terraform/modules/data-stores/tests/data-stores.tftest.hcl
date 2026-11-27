# Part 34 — data-stores module with a mock provider (no AWS).

mock_provider "aws" {
  mock_data "aws_secretsmanager_random_password" {
    defaults = { random_password = "mockPasswordOnlyForTests0123456789" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/mock" }
  }
  mock_resource "aws_msk_configuration" {
    defaults = { arn = "arn:aws:kafka:eu-central-1:111111111111:configuration/mock", latest_revision = 1 }
  }
  mock_resource "aws_msk_cluster" {
    defaults = { bootstrap_brokers_tls = "b-1.mock:9094,b-2.mock:9094,b-3.mock:9094" }
  }
  mock_resource "aws_mq_broker" {
    defaults = { instances = [{ console_url = "", ip_address = "", endpoints = ["amqps://b-mock.mq.eu-central-1.amazonaws.com:5671"] }] }
  }
  mock_resource "aws_rds_cluster" {
    defaults = { master_user_secret = [{ kms_key_id = "", secret_arn = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:core", secret_status = "active" }] }
  }
  mock_resource "aws_db_instance" {
    defaults = { master_user_secret = [{ kms_key_id = "", secret_arn = "arn:aws:secretsmanager:eu-central-1:111111111111:secret:db", secret_status = "active" }] }
  }
}

variables {
  name                     = "shopflow-test"
  environment              = "production"
  vpc_id                   = "vpc-mock"
  data_subnet_ids          = ["subnet-a", "subnet-b", "subnet-c"]
  client_security_group_id = "sg-cluster"
  ha                       = true
  deletion_protection      = true
  redis_auth_token         = "test-only-token-not-a-secret-0123456789"
}

run "production_core_is_a_multi_az_db_cluster" {
  command = apply

  assert {
    condition     = length(aws_rds_cluster.core) == 1 && length(aws_db_instance.core) == 0
    error_message = "production: the core database is a Multi-AZ DB cluster (ADR-023 sync standby)"
  }
  assert {
    condition     = aws_rds_cluster.core[0].manage_master_user_password && aws_rds_cluster.core[0].storage_encrypted
    error_message = "master password managed by RDS (never in state); storage encrypted"
  }
  assert {
    condition     = aws_rds_cluster.core[0].backup_retention_period == 14 && aws_rds_cluster.core[0].deletion_protection
    error_message = "14 days PITR (ADR-023) and deletion protection"
  }
  assert {
    condition     = aws_db_instance.standard.multi_az
    error_message = "auth/reporting: Multi-AZ instance in production"
  }
  assert {
    condition     = [for p in aws_rds_cluster_parameter_group.core[0].parameter : p.value if p.name == "rds.force_ssl"] == ["1"]
    error_message = "PostgreSQL refuses plain-text connections"
  }
}

run "every_store_only_from_the_cluster_on_its_port" {
  command = apply

  assert {
    condition = alltrue([for k, r in aws_vpc_security_group_ingress_rule.from_cluster :
    r.referenced_security_group_id == "sg-cluster" && r.from_port == r.to_port])
    error_message = "one port per store, from the cluster security group only"
  }
  assert {
    condition     = { for k, r in aws_vpc_security_group_ingress_rule.from_cluster : k => r.from_port } == { kafka = 9094, postgres = 5432, rabbitmq = 5671, redis = 6379 }
    error_message = "ports must match the production NetworkPolicy (5432, 5671, 9094, 6379)"
  }
}

run "messaging_is_replicated_and_encrypted" {
  command = apply

  assert {
    condition     = aws_msk_cluster.this.number_of_broker_nodes == 3 && aws_msk_cluster.this.encryption_info[0].encryption_in_transit[0].client_broker == "TLS"
    error_message = "three brokers, TLS only"
  }
  assert {
    condition     = strcontains(aws_msk_configuration.this.server_properties, "min.insync.replicas=2") && strcontains(aws_msk_configuration.this.server_properties, "auto.create.topics.enable=false")
    error_message = "acks=all survives one broker; topics are created on purpose (Part 11)"
  }
  assert {
    condition     = aws_mq_broker.this.deployment_mode == "CLUSTER_MULTI_AZ" && aws_mq_broker.this.publicly_accessible == false
    error_message = "quorum queues need a 3-node cluster (ADR-011); never public"
  }
  assert {
    condition     = output.rabbitmq_host == "b-mock.mq.eu-central-1.amazonaws.com" && length(output.kafka_brokers_tls) == 3
    error_message = "outputs give plain host names for the DNS module"
  }
}

run "redis_token_stays_out_of_the_state" {
  command = apply

  assert {
    condition     = aws_elasticache_replication_group.this.transit_encryption_enabled && aws_elasticache_replication_group.this.auth_token == null
    error_message = "TLS on, and the AUTH token is written write-only (auth_token_wo), so nothing is stored in auth_token"
  }
  assert {
    condition     = aws_secretsmanager_secret_version.redis_auth.secret_string == null
    error_message = "the secret value is written write-only, never kept in the state"
  }
}

run "staging_is_single_instance" {
  command = apply
  variables {
    environment         = "staging"
    ha                  = false
    deletion_protection = false
  }

  assert {
    condition     = length(aws_rds_cluster.core) == 0 && length(aws_db_instance.core) == 1 && !aws_db_instance.standard.multi_az
    error_message = "staging: single-AZ instances"
  }
  assert {
    condition     = aws_mq_broker.this.deployment_mode == "SINGLE_INSTANCE" && aws_elasticache_replication_group.this.num_cache_clusters == 1
    error_message = "staging: one broker, one cache node"
  }
  assert {
    condition     = aws_secretsmanager_secret.redis_auth.name == "shopflow/staging/redis-auth"
    error_message = "secrets are namespaced per environment"
  }
}

run "multi_az_cluster_needs_local_nvme_classes" {
  command = plan
  variables {
    postgres_core_instance_class = "db.m7g.large"
  }
  expect_failures = [var.postgres_core_instance_class]
}

run "part37_backup_account_may_use_the_data_key_for_copies" {
  command = apply
  variables {
    backup_account_id = "333333333333"
  }
  assert {
    condition     = strcontains(aws_kms_key.data.policy, "arn:aws:iam::333333333333:root") && strcontains(aws_kms_key.data.policy, "kms:CreateGrant")
    error_message = "the backup account can decrypt and re-encrypt for the cross-account copy"
  }
  assert {
    condition     = length(output.postgres_backup_arns) == 2
    error_message = "both PostgreSQL stores are handed to AWS Backup"
  }
}

run "part37_without_a_backup_account_the_key_policy_is_the_default" {
  command = apply
  assert {
    condition     = !strcontains(aws_kms_key.data.policy, "BackupAccountCopies")
    error_message = "no backup account → no extra principal"
  }
}
