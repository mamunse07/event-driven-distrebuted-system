# Part 34.5 — ShopFlow production: the shared composition (modules/environment) with production's values (terraform.tfvars).
#   tofu init -backend-config=backend.hcl && tofu plan -out=plan && tofu apply plan     (Part 35: in the pipeline)

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.70" } # exact version: .terraform.lock.hcl (committed)
  }
  backend "s3" {
    key          = "production/terraform.tfstate"
    region       = "eu-central-1"
    encrypt      = true
    use_lockfile = true
    # bucket: -backend-config=backend.hcl (the shared account's state bucket, bootstrap/)
  }
}

# The runner authenticates in the shared account (state) and assumes a role in THIS environment's account.
# allowed_account_ids: if credentials or the role ever point elsewhere, the provider refuses before any API call.
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/shopflow-terraform"
    session_name = "terraform-production"
  }
  default_tags {
    tags = { project = "shopflow", environment = "production", managed-by = "terraform", repo-path = "infrastructure/terraform/environments/production" }
  }
}

# Ephemeral: generated during plan/apply, never written to the plan file or the state (OpenTofu/Terraform ≥ 1.11).
ephemeral "aws_secretsmanager_random_password" "redis_auth" {
  password_length     = 48
  exclude_punctuation = true
}

module "shopflow" {
  source = "../../modules/environment"

  environment             = "production"
  region                  = var.region
  vpc_cidr                = var.vpc_cidr
  azs                     = var.azs
  nat_mode                = var.nat_mode
  interface_endpoints     = var.interface_endpoints
  kubernetes_version      = var.kubernetes_version
  api_public_access_cidrs = var.api_public_access_cidrs
  node_instance_types     = var.node_instance_types
  node_min                = var.node_min
  node_max                = var.node_max
  admin_role_arns         = var.admin_role_arns
  deploy_role_arn         = var.deploy_role_arn
  ha                      = var.ha
  deletion_protection     = var.deletion_protection
  postgres_version        = var.postgres_version
  kafka_instance_type     = var.kafka_instance_type
  mq_instance_type        = var.mq_instance_type
  redis_node_type         = var.redis_node_type
  redis_auth_token        = ephemeral.aws_secretsmanager_random_password.redis_auth.random_password
  redis_auth_version      = var.redis_auth_version
  backup_account_id       = var.backup_account_id # Part 37
  backup_copy_vault_arn   = var.backup_copy_vault_arn
  dr_region               = var.dr_region
}

output "cluster_name" { value = module.shopflow.cluster_name }
output "internal_zone" { value = module.shopflow.internal_zone }
output "kafka_brokers" { value = module.shopflow.kafka_brokers }
output "service_secret_names" { value = module.shopflow.service_secret_names }
output "addon_role_arns" { value = module.shopflow.addon_role_arns }
