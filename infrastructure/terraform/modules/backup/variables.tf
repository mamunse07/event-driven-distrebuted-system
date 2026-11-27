variable "name" { type = string }

variable "resource_arns" {
  description = "what is backed up: the PostgreSQL clusters and instances (modules/data-stores outputs)"
  type        = list(string)
  validation {
    condition     = length(var.resource_arns) > 0
    error_message = "nothing to back up"
  }
}

variable "copy_to_vault_arn" {
  description = "the locked vault in the backup account, another region (environments/backup); null = no copy (staging)"
  type        = string
  default     = null
  validation {
    condition     = var.copy_to_vault_arn == null || can(regex("^arn:aws:backup:[a-z0-9-]+:[0-9]{12}:backup-vault:", var.copy_to_vault_arn))
    error_message = "copy_to_vault_arn must be a backup vault ARN"
  }
}

variable "local_retention_days" {
  type    = number
  default = 35
}

variable "copy_retention_days" {
  description = "ADR-034: 90 days in the DR vault (its lock allows 7–120)"
  type        = number
  default     = 90
}

variable "tags" {
  type    = map(string)
  default = {}
}
