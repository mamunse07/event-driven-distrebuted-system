terraform {
  required_version = ">= 1.11" # OpenTofu ≥ 1.11 or Terraform ≥ 1.11: write-only (_wo) arguments
  required_providers {
    aws = { source = "hashicorp/aws", version = ">= 6.0, < 7.0" }
  }
}
