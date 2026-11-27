output "repository_urls" { value = { for k, r in aws_ecr_repository.service : k => r.repository_url } }
output "kms_key_arn" { value = aws_kms_key.ecr.arn }
