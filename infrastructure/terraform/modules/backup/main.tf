# Part 37 — AWS Backup for the PostgreSQL stores: a daily recovery point here, COPIED to a vault in another
# account AND another region (modules/backup-vault, environments/backup). Why both:
#   - another region: a regional outage (or a region-wide control-plane problem) does not take the copies with it
#   - another account: a compromised production account (or a mistaken `tofu destroy`) cannot delete them —
#     the vault there is locked (compliance mode) and only accepts copies
# In-region point-in-time recovery stays RDS's own automated backups (14 days, ADR-023; Part 27's PITR lab).
# Not here: MSK (events are re-published from the outbox or rebuilt, docs/dr/catalog.yaml), ElastiCache (a cache),
# Amazon MQ (commands are re-sent by sagas and outboxes).

resource "aws_kms_key" "backup" {
  #checkov:skip=CKV2_AWS_64:default key policy (account root → IAM policies)
  description             = "${var.name}: AWS Backup vault"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = var.tags
}

resource "aws_backup_vault" "local" {
  name          = "${var.name}-local"
  kms_key_arn   = aws_kms_key.backup.arn
  force_destroy = false
  tags          = var.tags
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  name               = "${var.name}-backup"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "backup" {
  for_each   = toset(["AWSBackupServiceRolePolicyForBackup", "AWSBackupServiceRolePolicyForRestores"])
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/${each.key}"
}

resource "aws_backup_plan" "this" {
  name = "${var.name}-daily"

  rule {
    rule_name         = "daily"
    target_vault_name = aws_backup_vault.local.name
    schedule          = "cron(30 2 * * ? *)" # after RDS's backup window (01:00–02:00 UTC)
    start_window      = 60
    completion_window = 360
    lifecycle {
      delete_after = var.local_retention_days
    }
    dynamic "copy_action" {
      for_each = var.copy_to_vault_arn == null ? [] : [var.copy_to_vault_arn]
      content {
        destination_vault_arn = copy_action.value
        lifecycle {
          delete_after = var.copy_retention_days
        }
      }
    }
  }
  tags = var.tags
}

resource "aws_backup_selection" "postgres" {
  name         = "${var.name}-postgres"
  plan_id      = aws_backup_plan.this.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = var.resource_arns
}
