variable "services" { type = list(string) }

variable "pull_account_ids" {
  description = "AWS accounts whose nodes pull images (staging, production)"
  type        = list(string)
  default     = []
}

variable "keep_images" {
  type    = number
  default = 50
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "replica_regions" {
  description = "Part 37: regions that receive a copy of every pushed image (the DR region)"
  type        = list(string)
  default     = []
}
