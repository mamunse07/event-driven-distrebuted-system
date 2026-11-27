# Part 34 — ECR in the SHARED account: one image, built once (Part 35), promoted staging → production by digest.

resource "aws_kms_key" "ecr" {
  #checkov:skip=CKV2_AWS_64:default key policy (account root → IAM policies)
  description         = "ShopFlow container images"
  enable_key_rotation = true
  tags                = var.tags
}

resource "aws_ecr_repository" "service" {
  for_each             = toset(var.services)
  name                 = "shopflow/${each.key}"
  image_tag_mutability = "IMMUTABLE" # 0.32.0 means the same bytes forever (ADR-027)
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.ecr.arn
  }
  tags = var.tags
}

resource "aws_ecr_lifecycle_policy" "service" {
  for_each   = aws_ecr_repository.service
  repository = each.value.name
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "untagged layers from failed or superseded builds"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 7 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "keep the last N releases (rollback reaches back far enough)"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = var.keep_images }
        action       = { type = "expire" }
      },
    ]
  })
}

data "aws_iam_policy_document" "pull" {
  statement {
    sid     = "PullFromWorkloadAccounts"
    actions = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
    principals {
      type        = "AWS"
      identifiers = [for id in var.pull_account_ids : "arn:aws:iam::${id}:root"]
    }
  }
}

resource "aws_ecr_repository_policy" "service" {
  for_each   = length(var.pull_account_ids) > 0 ? aws_ecr_repository.service : {}
  repository = each.value.name
  policy     = data.aws_iam_policy_document.pull.json
}

# Part 37: every image also in the DR region — a cluster rebuilt there (runbook dr-region-loss) pulls the SAME
# digests from a registry that does not share the primary region's fate. ECR replicates pushes from now on;
# images older than this configuration are copied once by the runbook (`crane copy`, digests unchanged).
data "aws_caller_identity" "current" {}

resource "aws_ecr_replication_configuration" "dr" {
  count = length(var.replica_regions) > 0 ? 1 : 0
  replication_configuration {
    rule {
      dynamic "destination" {
        for_each = var.replica_regions
        content {
          region      = destination.value
          registry_id = data.aws_caller_identity.current.account_id
        }
      }
      repository_filter {
        filter      = "shopflow/"
        filter_type = "PREFIX_MATCH"
      }
    }
  }
}
