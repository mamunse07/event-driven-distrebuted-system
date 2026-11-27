variable "environment" { type = string }
variable "vpc_id" { type = string }
variable "postgres_core_writer" { type = string }
variable "postgres_core_reader" { type = string }
variable "postgres_standard" { type = string }
variable "rabbitmq_host" { type = string }
variable "redis_primary" { type = string }

variable "kafka_broker_count" {
  description = "number of brokers — known before apply (the hosts are not)"
  type        = number
}

variable "kafka_brokers" {
  description = "host:port of each broker"
  type        = list(string)
}

variable "tags" {
  type    = map(string)
  default = {}
}
