variable "name" { type = string }

variable "kubernetes_version" {
  description = "EKS minor version, e.g. \"1.34\" (the lab ran k3s 1.34)"
  type        = string
}

variable "subnet_ids" {
  description = "app-tier subnets (nodes, pods, control-plane ENIs)"
  type        = list(string)
}

variable "public_access_cidrs" {
  description = "CIDRs allowed to reach the PUBLIC API endpoint; empty = private endpoint only (VPN/bastion/CI in the VPC)"
  type        = list(string)
  default     = []
  validation {
    condition     = !contains(var.public_access_cidrs, "0.0.0.0/0")
    error_message = "The Kubernetes API must not be open to the whole internet."
  }
}

variable "node_instance_types" {
  type    = list(string)
  default = ["m7i.large"]
}

variable "node_min" {
  type = number
  validation {
    condition     = var.node_min >= 1
    error_message = "node_min ≥ 1"
  }
}

variable "node_max" { type = number }

variable "node_disk_gib" {
  type    = number
  default = 50
}

variable "admin_role_arns" {
  description = "IAM roles with cluster-admin (platform team, break-glass)"
  type        = list(string)
  default     = []
}

variable "deploy_role_arn" {
  description = "IAM role of the deployment pipeline (Part 35); null = none yet"
  type        = string
  default     = null
}

variable "deploy_namespaces" {
  type    = list(string)
  default = ["shopflow", "monitoring"]
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "tags" {
  type    = map(string)
  default = {}
}
