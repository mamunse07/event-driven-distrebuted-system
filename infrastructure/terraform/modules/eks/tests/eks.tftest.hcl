# Part 34 — EKS module with a mock provider (no AWS). See modules/network/tests for what mocks can and cannot prove.

mock_provider "aws" {
  mock_data "aws_eks_addon_version" {
    defaults = { version = "v1.0.0-eksbuild.1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/mock" }
  }
  mock_resource "aws_launch_template" {
    defaults = { id = "lt-0123456789abcdef0", latest_version = 1 }
  }
  mock_resource "aws_eks_cluster" {
    defaults = { arn = "arn:aws:eks:eu-central-1:111111111111:cluster/mock" }
  }
}

variables {
  name                = "shopflow-test"
  kubernetes_version  = "1.34"
  subnet_ids          = ["subnet-a", "subnet-b", "subnet-c"]
  node_min            = 3
  node_max            = 9
  admin_role_arns     = ["arn:aws:iam::111111111111:role/platform-admin"]
  deploy_role_arn     = "arn:aws:iam::111111111111:role/shopflow-deploy"
  public_access_cidrs = []
}

run "private_api_and_no_implicit_admin" {
  command = plan

  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].endpoint_public_access == false && aws_eks_cluster.this.vpc_config[0].endpoint_private_access
    error_message = "with no allowed CIDRs the API endpoint is private only"
  }
  assert {
    condition     = aws_eks_cluster.this.access_config[0].authentication_mode == "API" && aws_eks_cluster.this.access_config[0].bootstrap_cluster_creator_admin_permissions == false
    error_message = "access entries only; the Terraform runner is not cluster-admin by accident"
  }
  assert {
    condition     = aws_eks_cluster.this.encryption_config[0].resources == toset(["secrets"])
    error_message = "Kubernetes Secrets are envelope-encrypted with our KMS key"
  }
  assert {
    condition     = aws_eks_cluster.this.upgrade_policy[0].support_type == "STANDARD"
    error_message = "no silent extended-support surcharge"
  }
}

run "pods_cannot_borrow_the_node_role" {
  command = plan

  assert {
    condition     = aws_launch_template.node.metadata_options[0].http_tokens == "required" && aws_launch_template.node.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "IMDSv2 with hop limit 1: containers cannot reach the instance credentials"
  }
  assert {
    condition     = aws_launch_template.node.block_device_mappings[0].ebs[0].encrypted == "true"
    error_message = "node disks are encrypted"
  }
}

run "network_policies_are_enforced" {
  command = plan

  assert {
    condition     = jsondecode(aws_eks_addon.this["vpc-cni"].configuration_values).enableNetworkPolicy == "true"
    error_message = "without this the VPC CNI ignores every NetworkPolicy of ADR-028"
  }
  assert {
    condition     = contains(keys(aws_eks_addon.this), "eks-pod-identity-agent")
    error_message = "Pod Identity needs its agent"
  }
}

run "deploy_role_is_namespace_scoped" {
  command = plan

  assert {
    condition     = aws_eks_access_policy_association.deploy[0].access_scope[0].type == "namespace" && toset(aws_eks_access_policy_association.deploy[0].access_scope[0].namespaces) == toset(["shopflow", "monitoring"])
    error_message = "the pipeline is admin only inside the application namespaces"
  }
  assert {
    condition     = endswith(aws_eks_access_policy_association.admin["arn:aws:iam::111111111111:role/platform-admin"].policy_arn, "AmazonEKSClusterAdminPolicy")
    error_message = "platform admins get cluster-admin"
  }
}

run "public_endpoint_needs_explicit_cidrs" {
  command = plan
  variables {
    public_access_cidrs = ["203.0.113.0/24"]
  }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].endpoint_public_access && aws_eks_cluster.this.vpc_config[0].public_access_cidrs == toset(["203.0.113.0/24"])
    error_message = "public endpoint only for the listed CIDRs"
  }
}

run "rejects_an_api_open_to_the_internet" {
  command = plan
  variables {
    public_access_cidrs = ["0.0.0.0/0"]
  }
  expect_failures = [var.public_access_cidrs]
}
