# Lab only: an OpenTofu/Terraform OVERRIDE file. labs/part-34/moto-lab.sh copies it next to a stack (with
# @ACCOUNT_PORT@ filled in); it is merged into the stack's own provider and backend blocks, so the stack itself
# runs UNCHANGED against moto, a local emulator of the AWS APIs. One moto per "account":
#   :5000 shared (000000000000: the state bucket) · :5001 staging (111111111111) · :5002 production (222222222222)
# /etc/hosts: moto.lab and <account>.moto.lab → 127.0.0.1 (the S3 Control client prefixes the account ID).
# Nothing like this belongs in a real stack.
terraform {
  backend "s3" {
    bucket                      = "shopflow-terraform-state-000000000000"
    region                      = "eu-central-1"
    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    access_key                  = "lab"
    secret_key                  = "lab"
    endpoints                   = { s3 = "http://127.0.0.1:5000", sts = "http://127.0.0.1:5000" }
  }
}

provider "aws" {
  access_key                  = "lab"
  secret_key                  = "lab"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  s3_use_path_style           = true
  endpoints {
    ec2            = "http://127.0.0.1:@ACCOUNT_PORT@"
    iam            = "http://127.0.0.1:@ACCOUNT_PORT@"
    sts            = "http://127.0.0.1:@ACCOUNT_PORT@"
    s3             = "http://127.0.0.1:@ACCOUNT_PORT@"
    s3control      = "http://moto.lab:@ACCOUNT_PORT@" # the S3 Control client prefixes the account ID to the host
    kms            = "http://127.0.0.1:@ACCOUNT_PORT@"
    logs           = "http://127.0.0.1:@ACCOUNT_PORT@"
    secretsmanager = "http://127.0.0.1:@ACCOUNT_PORT@"
    route53        = "http://127.0.0.1:@ACCOUNT_PORT@"
    ecr            = "http://127.0.0.1:@ACCOUNT_PORT@"
    eks            = "http://127.0.0.1:@ACCOUNT_PORT@"
    rds            = "http://127.0.0.1:@ACCOUNT_PORT@"
    kafka          = "http://127.0.0.1:@ACCOUNT_PORT@"
    mq             = "http://127.0.0.1:@ACCOUNT_PORT@"
    elasticache    = "http://127.0.0.1:@ACCOUNT_PORT@"
  }
}
