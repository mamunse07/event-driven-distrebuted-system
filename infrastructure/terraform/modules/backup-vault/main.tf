# Part 37 — the DR vault: in the BACKUP account (nothing else runs there), in the DR region (eu-west-1).
# Production's backup plan copies into it daily (modules/backup). Vault Lock in compliance mode: once the grace
# period (changeable_for_days) is over, NOBODY — not the root user of this account, not AWS support — can delete a
# recovery point before min_retention_days, shorten retention, or remove the lock. That is the point: a ransomware
# actor with production's admin role, or a mistaken destroy, cannot take the last copy with it.

resource "aws_kms_key" "vault" {
  #checkov:skip=CKV2_AWS_64:default key policy (account root → IAM policies)
  description             = "ShopFlow DR vault (${var.name})"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = var.tags
}

resource "aws_backup_vault" "dr" {
  name          = var.name
  kms_key_arn   = aws_kms_key.vault.arn
  force_destroy = false
  tags          = var.tags
}

resource "aws_backup_vault_lock_configuration" "dr" {
  backup_vault_name   = aws_backup_vault.dr.name
  min_retention_days  = var.min_retention_days
  max_retention_days  = var.max_retention_days
  changeable_for_days = var.changeable_for_days # after this, compliance mode: immutable
}

# Who may copy INTO the vault: the source accounts' AWS Backup, nothing else. No one may delete through policy.
# (jsonencode, not a policy-document data source: the content is then visible to the module's tests.)
locals {
  vault_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AcceptCopiesFromWorkloadAccounts"
        Effect    = "Allow"
        Action    = "backup:CopyIntoBackupVault"
        Resource  = "*"
        Principal = { AWS = [for id in var.source_account_ids : "arn:aws:iam::${id}:root"] }
      },
      {
        Sid       = "NoDeletesThroughThisPolicy"
        Effect    = "Deny"
        Action    = ["backup:DeleteRecoveryPoint", "backup:UpdateRecoveryPointLifecycle", "backup:DeleteBackupVault"]
        Resource  = "*"
        Principal = { AWS = "*" }
      },
    ]
  })
}

resource "aws_backup_vault_policy" "dr" {
  backup_vault_name = aws_backup_vault.dr.name
  policy            = local.vault_policy
}
