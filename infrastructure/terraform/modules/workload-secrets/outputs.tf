output "secret_arns" { value = { for k, s in aws_secretsmanager_secret.service : k => s.arn } }
output "secret_names" { value = { for k, s in aws_secretsmanager_secret.service : k => s.name } }
output "reader_policy_json" { value = data.aws_iam_policy_document.reader.json }
