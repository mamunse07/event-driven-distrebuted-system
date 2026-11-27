# Part 37 — the DR vault (backup account, DR region) with a mock provider.

mock_provider "aws" {
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:333333333333:key/mock" }
  }
}

variables {
  name               = "shopflow-dr"
  source_account_ids = ["222222222222"]
}

run "locked_in_compliance_mode_and_copy_only" {
  command = apply
  assert {
    condition     = aws_backup_vault_lock_configuration.dr.min_retention_days == 7 && aws_backup_vault_lock_configuration.dr.changeable_for_days == 3
    error_message = "vault lock: 7-day minimum, compliance mode after 3 days"
  }
  assert {
    condition     = strcontains(aws_backup_vault_policy.dr.policy, "backup:CopyIntoBackupVault") && strcontains(aws_backup_vault_policy.dr.policy, "arn:aws:iam::222222222222:root")
    error_message = "production may copy into the vault"
  }
  assert {
    condition     = strcontains(aws_backup_vault_policy.dr.policy, "\"Deny\"") && strcontains(aws_backup_vault_policy.dr.policy, "backup:DeleteRecoveryPoint")
    error_message = "the vault policy denies deletes"
  }
  assert {
    condition     = !aws_backup_vault.dr.force_destroy
    error_message = "a destroy never takes the recovery points with it"
  }
}

run "the_lock_grace_period_cannot_be_shorter_than_aws_allows" {
  command = plan
  variables {
    changeable_for_days = 1
  }
  expect_failures = [var.changeable_for_days]
}
