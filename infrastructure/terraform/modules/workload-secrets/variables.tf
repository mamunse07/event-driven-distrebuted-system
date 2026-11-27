variable "environment" { type = string }
variable "services" { type = list(string) }

variable "extra_readable_secret_arns" {
  description = "other secrets the operator may sync (e.g. the Redis AUTH token from data-stores)"
  type        = list(string)
  default     = []
}

variable "extra_kms_key_arns" {
  type    = list(string)
  default = []
}

variable "recovery_window_days" {
  type    = number
  default = 30
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "replica_region" {
  description = "Part 37: the DR region that holds a replica of every service secret (null = none, staging)"
  type        = string
  default     = null
}

variable "replica_kms_key_id" {
  type    = string
  default = null
}
