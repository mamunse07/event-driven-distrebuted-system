# Part 34 — one Secrets Manager secret per service: shopflow/<environment>/<service>, a JSON object whose keys
# are the file names the pods expect (database-url, rabbitmq-url, …: the lab overlay's secretGenerator).
# Terraform creates the CONTAINERS and who may read them; it never sees the values (runbook: who writes them).
# The External Secrets Operator copies them into Kubernetes Secrets (overlays/production/external-secrets.yaml).

resource "aws_kms_key" "secrets" {
  #checkov:skip=CKV2_AWS_64:default key policy (account root → IAM policies)
  description         = "ShopFlow ${var.environment}: service secrets"
  enable_key_rotation = true
  tags                = var.tags
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/shopflow-${var.environment}-service-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

resource "aws_secretsmanager_secret" "service" {
  #checkov:skip=CKV2_AWS_57:values are written by the runbook (database users, broker users); rotation per secret type, not one Lambda
  for_each                = toset(var.services)
  name                    = "shopflow/${var.environment}/${each.key}"
  description             = "ShopFlow ${var.environment}: ${each.key} (JSON; keys = file names under /run/secrets/shopflow)"
  kms_key_id              = aws_kms_key.secrets.arn
  recovery_window_in_days = var.recovery_window_days
  # Part 37: a replica in the DR region — a cluster rebuilt there (runbook dr-region-loss) reads the same secrets.
  # The replica uses the region's AWS-managed key (aws/secretsmanager) unless replica_kms_key_id is given.
  dynamic "replica" {
    for_each = var.replica_region == null ? [] : [var.replica_region]
    content {
      region     = replica.value
      kms_key_id = var.replica_kms_key_id
    }
  }
  tags = merge(var.tags, { "shopflow:service" = each.key })
}

# What the External Secrets Operator may read: these secrets, decrypted with this key — nothing else.
data "aws_iam_policy_document" "reader" {
  statement {
    sid       = "ReadServiceSecrets"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = concat([for s in aws_secretsmanager_secret.service : s.arn], var.extra_readable_secret_arns)
  }
  statement {
    sid       = "DecryptThem"
    actions   = ["kms:Decrypt"]
    resources = concat([aws_kms_key.secrets.arn], var.extra_kms_key_arns)
  }
}
