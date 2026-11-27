variable "name" {
  description = "Prefix for every resource, e.g. shopflow-production"
  type        = string
}

variable "region" {
  description = "AWS region (endpoint service names)"
  type        = string
}

variable "cidr" {
  description = "VPC CIDR, a /16 (the tier layout in main.tf assumes it)"
  type        = string
  validation {
    condition     = can(cidrnetmask(var.cidr)) && endswith(var.cidr, "/16")
    error_message = "cidr must be a /16, e.g. 10.0.0.0/16."
  }
}

variable "azs" {
  description = "Exactly three availability zones"
  type        = list(string)
  validation {
    condition     = length(var.azs) == 3
    error_message = "ShopFlow spreads every tier over three availability zones."
  }
}

variable "nat_mode" {
  description = "one_per_az (production: an AZ outage keeps the other AZs' egress) or single (staging: cheaper)"
  type        = string
  default     = "one_per_az"
  validation {
    condition     = contains(["one_per_az", "single"], var.nat_mode)
    error_message = "nat_mode is one_per_az or single."
  }
}

variable "interface_endpoints" {
  description = "Interface endpoint services, e.g. [\"ecr.api\", \"ecr.dkr\", \"sts\", \"secretsmanager\"]"
  type        = list(string)
  default     = []
}

variable "flow_logs" {
  description = "Record rejected traffic in CloudWatch Logs"
  type        = bool
  default     = true
}

variable "flow_log_retention_days" {
  description = "REJECT-only flow logs are small; a year covers an investigation that starts late"
  type        = number
  default     = 365
}

variable "logs_kms_key_arn" {
  description = "KMS key for the flow-log group (null: CloudWatch's own encryption)"
  type        = string
  default     = null
}

variable "tags" {
  type    = map(string)
  default = {}
}
