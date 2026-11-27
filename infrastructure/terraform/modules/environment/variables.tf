variable "environment" {
  type = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "staging or production."
  }
}

variable "region" { type = string }
variable "vpc_cidr" { type = string }
variable "azs" { type = list(string) }
variable "nat_mode" { type = string }

variable "interface_endpoints" {
  type    = list(string)
  default = []
}

variable "kubernetes_version" { type = string }

variable "api_public_access_cidrs" {
  type    = list(string)
  default = []
}

variable "node_instance_types" { type = list(string) }
variable "node_min" { type = number }
variable "node_max" { type = number }

variable "admin_role_arns" { type = list(string) }

variable "deploy_role_arn" {
  type    = string
  default = null
}

variable "ha" { type = bool }
variable "deletion_protection" { type = bool }

variable "postgres_version" { type = string }

variable "postgres_core_instance_class" {
  type    = string
  default = "db.m6gd.large"
}

variable "kafka_instance_type" { type = string }
variable "mq_instance_type" { type = string }
variable "redis_node_type" { type = string }

variable "redis_auth_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "redis_auth_version" {
  type    = number
  default = 1
}

variable "services" {
  description = "services with a secret (shopflow/<environment>/<service>)"
  type        = list(string)
  default = ["api-gateway", "auth-service", "order-service", "inventory-service", "payment-service",
  "product-service", "search-service", "notification-service", "reporting-service"]
}

variable "backup_account_id" {
  description = "Part 37: the backup account (locked DR vault); null = no cross-account copy"
  type        = string
  default     = null
}

variable "backup_copy_vault_arn" {
  description = "Part 37: environments/backup's vault_arn; null = no copy"
  type        = string
  default     = null
  validation {
    condition     = (var.backup_copy_vault_arn == null) == (var.backup_account_id == null)
    error_message = "backup_copy_vault_arn and backup_account_id go together (the key policy must allow the copy)"
  }
}

variable "dr_region" {
  description = "Part 37: region for secret replicas (null = none)"
  type        = string
  default     = null
}
