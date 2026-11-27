# Part 37 — backup module with a mock provider (no AWS).

mock_provider "aws" {
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:222222222222:key/mock" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/mock-backup" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

variables {
  name          = "shopflow-production"
  resource_arns = ["arn:aws:rds:eu-central-1:222222222222:cluster:shopflow-production-core", "arn:aws:rds:eu-central-1:222222222222:db:shopflow-production-standard"]
}

run "production_copies_daily_to_the_locked_dr_vault" {
  command = apply
  variables {
    copy_to_vault_arn = "arn:aws:backup:eu-west-1:333333333333:backup-vault:shopflow-dr"
  }
  assert {
    condition     = one(aws_backup_plan.this.rule).schedule == "cron(30 2 * * ? *)"
    error_message = "daily, after RDS's backup window"
  }
  assert {
    condition     = one(one(aws_backup_plan.this.rule).copy_action).destination_vault_arn == "arn:aws:backup:eu-west-1:333333333333:backup-vault:shopflow-dr"
    error_message = "every recovery point is copied to the DR vault"
  }
  assert {
    condition     = one(one(one(aws_backup_plan.this.rule).copy_action).lifecycle).delete_after == 90 && one(one(aws_backup_plan.this.rule).lifecycle).delete_after == 35
    error_message = "ADR-034: 35 days here, 90 days in the DR vault"
  }
  assert {
    condition     = length(aws_backup_selection.postgres.resources) == 2
    error_message = "both PostgreSQL stores are selected"
  }
}

run "staging_has_no_copy" {
  command = apply
  assert {
    condition     = length(one(aws_backup_plan.this.rule).copy_action) == 0
    error_message = "no copy_to_vault_arn → no cross-account copy"
  }
}

run "refuses_a_copy_target_that_is_not_a_vault" {
  command = plan
  variables {
    copy_to_vault_arn = "arn:aws:s3:::some-bucket"
  }
  expect_failures = [var.copy_to_vault_arn]
}
