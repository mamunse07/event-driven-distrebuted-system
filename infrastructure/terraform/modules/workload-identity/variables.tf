variable "cluster_name" { type = string }
variable "cluster_arn" { type = string }

variable "identities" {
  description = "name → { namespace, service_account, policy_json }"
  type = map(object({
    namespace       = string
    service_account = string
    policy_json     = string
  }))
}

variable "tags" {
  type    = map(string)
  default = {}
}
