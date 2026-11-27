# Part 37 — the BACKUP account: one locked vault in the DR region, and nothing else. Its own state, its own
# credentials; the pipeline's production role cannot assume into this account (separate trust, ADR-034).
#   tofu init -backend-config=backend.hcl && tofu plan -out=plan && tofu apply plan     (by a person, rarely)

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.70" }
  }
  backend "s3" {
    key          = "backup/terraform.tfstate"
    region       = "eu-central-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = "eu-west-1" # the DR region: not the primary's
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { project = "shopflow", environment = "backup", managed-by = "terraform", repo-path = "infrastructure/terraform/environments/backup" }
  }
}

variable "account_id" { type = string }
variable "source_account_ids" { type = list(string) }

module "vault" {
  source             = "../../modules/backup-vault"
  name               = "shopflow-dr"
  source_account_ids = var.source_account_ids
}

output "vault_arn" { value = module.vault.vault_arn } # → production's backup_copy_vault_arn
