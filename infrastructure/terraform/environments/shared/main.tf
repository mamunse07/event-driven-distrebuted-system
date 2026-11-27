# Part 34 — the shared (tooling) account: container images. One registry; staging and production pull from it.

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.70" }
  }
  backend "s3" {
    key          = "shared/terraform.tfstate"
    region       = "eu-central-1"
    encrypt      = true
    use_lockfile = true # S3 conditional writes: a second apply waits/fails instead of corrupting the state
    # bucket: -backend-config=backend.hcl (account-specific)
  }
}

provider "aws" {
  region              = "eu-central-1"
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { project = "shopflow", environment = "shared", managed-by = "terraform", repo-path = "infrastructure/terraform/environments/shared" }
  }
}

variable "account_id" { type = string }
variable "pull_account_ids" { type = list(string) }

module "registry" {
  source = "../../modules/registry"
  services = ["api-gateway", "auth-service", "order-service", "inventory-service", "payment-service",
  "product-service", "search-service", "notification-service", "reporting-service"]
  pull_account_ids = var.pull_account_ids
  replica_regions  = ["eu-west-1"] # Part 37: DR region
}

output "repository_urls" { value = module.registry.repository_urls }
