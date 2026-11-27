variable "name" { type = string }

variable "source_account_ids" {
  description = "workload accounts that copy into this vault (production)"
  type        = list(string)
  validation {
    condition     = length(var.source_account_ids) > 0 && alltrue([for id in var.source_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "source_account_ids: 12-digit account ids"
  }
}

variable "min_retention_days" {
  type    = number
  default = 7
}

variable "max_retention_days" {
  type    = number
  default = 120
}

variable "changeable_for_days" {
  description = "grace period before the lock becomes immutable (AWS minimum: 3)"
  type        = number
  default     = 3
  validation {
    condition     = var.changeable_for_days >= 3
    error_message = "AWS requires at least 3 days before compliance mode"
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}
