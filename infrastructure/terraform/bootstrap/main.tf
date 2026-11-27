# Part 34.5 — the one stack with LOCAL state: it creates the bucket every other stack keeps its state in.
# Run once per organisation from an admin workstation, then keep its terraform.tfstate somewhere safe (or
# migrate it into the bucket it created: `tofu init -migrate-state` with a backend block added).
#
#   shopflow-terraform-state-<account>   versioned (a bad apply can be rolled back to an older state),
#                                        SSE-KMS, public access blocked, TLS only, lock files (use_lockfile)

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = ">= 6.0, < 7.0" }
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id] # refuse to run against any other account
  default_tags {
    tags = { project = "shopflow", stack = "bootstrap", managed-by = "terraform" }
  }
}

variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "account_id" {
  description = "the shared/tooling account that holds the state bucket and ECR"
  type        = string
}

resource "aws_kms_key" "state" {
  #checkov:skip=CKV2_AWS_64:default key policy: the account root delegates to IAM; access is granted by IAM policies
  description         = "ShopFlow Terraform state"
  enable_key_rotation = true
}

resource "aws_s3_bucket" "state" {
  #checkov:skip=CKV_AWS_144:cross-region copy of state is part of the DR plan (Part 37), not of the bootstrap
  #checkov:skip=CKV_AWS_18:access is audited with CloudTrail data events on this bucket (org trail), not S3 server access logs
  #checkov:skip=CKV2_AWS_62:nothing consumes state-bucket events
  bucket = "shopflow-terraform-state-${var.account_id}"
  lifecycle {
    prevent_destroy = true # the state of every environment lives here
  }
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced" # no ACLs
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.state.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    id     = "old-state-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

data "aws_iam_policy_document" "tls_only" {
  statement {
    sid     = "DenyPlainHTTP"
    effect  = "Deny"
    actions = ["s3:*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = data.aws_iam_policy_document.tls_only.json
}

output "state_bucket" { value = aws_s3_bucket.state.bucket }
output "state_kms_key_arn" { value = aws_kms_key.state.arn }
