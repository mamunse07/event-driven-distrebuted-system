# Part 34 — the contract between this Terraform and the Kubernetes production overlay (Part 32), tested
# without AWS: the overlay's YAML is read and compared with what the modules would create.

mock_provider "aws" {
  mock_data "aws_eks_addon_version" {
    defaults = { version = "v1.0.0-eksbuild.1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_secretsmanager_random_password" {
    defaults = { random_password = "mockPasswordOnlyForTests0123456789" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::222222222222:role/mock" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::222222222222:policy/mock" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:222222222222:key/mock" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:222222222222:log-group:mock" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0123456789abcdef0", latest_version = 1 }
  }
  mock_resource "aws_eks_cluster" {
    defaults = { arn = "arn:aws:eks:eu-central-1:222222222222:cluster/shopflow-production" }
  }
  mock_resource "aws_msk_configuration" {
    defaults = { arn = "arn:aws:kafka:eu-central-1:222222222222:configuration/mock", latest_revision = 1 }
  }
  mock_resource "aws_msk_cluster" {
    defaults = { bootstrap_brokers_tls = "b-1.mock.kafka.eu-central-1.amazonaws.com:9094,b-2.mock.kafka.eu-central-1.amazonaws.com:9094,b-3.mock.kafka.eu-central-1.amazonaws.com:9094" }
  }
  mock_resource "aws_mq_broker" {
    defaults = { instances = [{ console_url = "", ip_address = "", endpoints = ["amqps://b-mock.mq.eu-central-1.amazonaws.com:5671"] }] }
  }
  mock_resource "aws_rds_cluster" {
    defaults = { master_user_secret = [{ kms_key_id = "", secret_arn = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:core", secret_status = "active" }] }
  }
  mock_resource "aws_db_instance" {
    defaults = { master_user_secret = [{ kms_key_id = "", secret_arn = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:db", secret_status = "active" }] }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-central-1:222222222222:secret:mock" }
  }
}

variables {
  environment         = "production"
  region              = "eu-central-1"
  vpc_cidr            = "10.0.0.0/16"
  azs                 = ["eu-central-1a", "eu-central-1b", "eu-central-1c"]
  nat_mode            = "one_per_az"
  kubernetes_version  = "1.34"
  node_instance_types = ["m7i.large"]
  node_min            = 3
  node_max            = 9
  admin_role_arns     = ["arn:aws:iam::222222222222:role/platform-admin"]
  ha                  = true
  deletion_protection = true
  postgres_version    = "16.10"
  kafka_instance_type = "kafka.m7g.large"
  mq_instance_type    = "mq.m5.large"
  redis_node_type     = "cache.m7g.large"
  redis_auth_token    = "test-only-token-not-a-secret-0123456789"
}

run "network_policy_cidrs_match_the_vpc" {
  command = apply

  # overlays/production/network.yaml: egress to the data stores
  assert {
    condition     = yamldecode(file("../../../k8s/overlays/production/network.yaml")).spec.egress[0].to[0].ipBlock.cidr == output.data_tier_cidr
    error_message = "the NetworkPolicy's data-store CIDR must be the VPC's data tier"
  }
  # overlays/production/kustomization.yaml: the ALB (public subnets) may reach the gateway
  assert {
    condition = strcontains(
      [for p in yamldecode(file("../../../k8s/overlays/production/kustomization.yaml")).patches : p.patch if try(p.target.name, "") == "api-gateway-ingress"][0],
    output.public_tier_cidr)
    error_message = "the gateway's ingress policy must allow the VPC's public tier (ALB, target-type ip)"
  }
}

run "network_policy_ports_match_the_data_stores" {
  command = apply

  assert {
    condition     = toset([for p in yamldecode(file("../../../k8s/overlays/production/network.yaml")).spec.egress[0].ports : p.port]) == toset(values(output.data_store_ports))
    error_message = "the NetworkPolicy ports must be the data stores' ports (PostgreSQL, AMQPS, Kafka TLS, Redis)"
  }
}

run "stable_names_for_the_manifests" {
  command = apply

  # every ExternalName in overlays/production/data-stores.yaml (several YAML documents) must be a record
  assert {
    condition = alltrue([
      for doc in split("\n---\n", file("../../../k8s/overlays/production/data-stores.yaml")) :
      contains(output.internal_names, yamldecode(doc).spec.externalName)
    ])
    error_message = "an ExternalName in the production overlay has no record in the private zone"
  }
  # KAFKA_BROKERS in the overlay's ConfigMap patch = all three brokers by stable name, TLS port
  assert {
    condition = one(flatten([
      for p in yamldecode(file("../../../k8s/overlays/production/kustomization.yaml")).patches : [
        for op in yamldecode(p.patch) : op.value if op.path == "/data/KAFKA_BROKERS"
      ] if try(p.target.name, "") == "shopflow-common"
    ])) == output.kafka_brokers
    error_message = "the overlay's KAFKA_BROKERS must list the brokers Terraform names"
  }
}

run "secrets_for_every_service_the_overlay_mounts" {
  command = apply

  # every ExternalSecret in the overlay reads a secret that Terraform creates
  assert {
    condition = alltrue([
      for doc in split("\n---\n", file("../../../k8s/overlays/production/external-secrets.yaml")) :
      contains(values(output.service_secret_names), yamldecode(doc).spec.dataFrom[0].extract.key)
      if yamldecode(doc).kind == "ExternalSecret"
    ])
    error_message = "an ExternalSecret points to a secret Terraform does not create"
  }
  assert {
    condition     = contains(keys(output.addon_role_arns), "external-secrets") && contains(keys(output.addon_role_arns), "aws-load-balancer-controller")
    error_message = "the two add-ons that call AWS get Pod Identity roles"
  }
}
