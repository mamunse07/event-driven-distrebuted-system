variable "name" { type = string }

variable "environment" {
  description = "staging | production (secret paths: shopflow/<environment>/…)"
  type        = string
}

variable "vpc_id" { type = string }

variable "data_subnet_ids" {
  description = "the three data-tier subnets"
  type        = list(string)
  validation {
    condition     = length(var.data_subnet_ids) == 3
    error_message = "one data subnet per AZ (MSK places one broker in each)."
  }
}

variable "client_security_group_id" {
  description = "the EKS cluster security group (nodes and pods)"
  type        = string
}

variable "ha" {
  description = "production topology (multi-AZ everything) vs staging (single instances)"
  type        = bool
}

variable "deletion_protection" { type = bool }

variable "backup_retention_days" {
  type    = number
  default = 14
  validation {
    condition     = var.backup_retention_days >= 7 && var.backup_retention_days <= 35
    error_message = "7–35 days (ADR-023 asks for 14)."
  }
}

variable "postgres_version" {
  description = "full RDS engine version — check `aws rds describe-db-engine-versions --engine postgres`"
  type        = string
  default     = "16.10"
}

variable "postgres_core_instance_class" {
  description = "Multi-AZ DB clusters need instance classes with local NVMe (…d): db.m6gd, db.r6gd, db.m6id, …"
  type        = string
  default     = "db.m6gd.large"
  validation {
    condition     = can(regex("^db\\.[a-z0-9]+d[n]?\\.", var.postgres_core_instance_class))
    error_message = "a Multi-AZ DB cluster instance class has local storage: db.<family>d.<size> (e.g. db.m6gd.large)."
  }
}

variable "postgres_core_storage_gib" {
  type    = number
  default = 200
}

variable "postgres_standard_instance_class" {
  type    = string
  default = "db.m7g.large"
}

variable "postgres_small_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "kafka_version" {
  type    = string
  default = "3.9.x"
}

variable "kafka_instance_type" {
  type    = string
  default = "kafka.m7g.large"
}

variable "kafka_storage_gib" {
  type    = number
  default = 500
}

variable "rabbitmq_version" {
  type    = string
  default = "3.13"
}

variable "mq_instance_type" {
  type    = string
  default = "mq.m5.large"
}

variable "redis_version" {
  type    = string
  default = "7.1"
}

variable "redis_node_type" {
  type    = string
  default = "cache.m7g.large"
}

variable "redis_auth_token" {
  description = "ElastiCache AUTH token, 16–128 characters — ephemeral: never stored in plan or state"
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "redis_auth_version" {
  description = "bump to generate and write a new AUTH token"
  type        = number
  default     = 1
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "backup_account_id" {
  description = "Part 37: the account whose locked vault receives the backup copies (null = no cross-account copy)"
  type        = string
  default     = null
}
