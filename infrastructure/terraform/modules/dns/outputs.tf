output "zone_name" { value = aws_route53_zone.internal.name }
output "names" { value = sort([for r in aws_route53_record.service : r.name]) }
output "kafka_brokers" {
  description = "the value for KAFKA_BROKERS in the production overlay"
  value       = join(",", [for k in sort(keys(local.kafka)) : "${k}.${aws_route53_zone.internal.name}:9094"])
}
