variable "account_id" { type = string }

variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "vpc_cidr" { type = string }

variable "azs" {
  type    = list(string)
  default = ["eu-central-1a", "eu-central-1b", "eu-central-1c"]
}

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
variable "kafka_instance_type" { type = string }
variable "mq_instance_type" { type = string }
variable "redis_node_type" { type = string }

variable "redis_auth_version" {
  type    = number
  default = 1
}

variable "backup_account_id" {
  type    = string
  default = null
}

variable "backup_copy_vault_arn" {
  type    = string
  default = null
}

variable "dr_region" {
  type    = string
  default = null
}
