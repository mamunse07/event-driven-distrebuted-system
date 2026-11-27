# Part 34 — the EKS cluster ADR-007 chose: control plane (AWS), one managed node group in the app subnets,
# the AWS-managed add-ons Terraform owns, and who may use the Kubernetes API (access entries).
#
# What is NOT here (34.6): anything that lives INSIDE Kubernetes — ShopFlow's manifests (Kustomize, ADR-028)
# and the in-cluster add-ons installed from Helm charts (AWS Load Balancer Controller, External Secrets,
# metrics-server, Prometheus). Terraform creates only their IAM (modules/workload-identity).

locals {
  tags = merge(var.tags, { "shopflow:cluster" = var.name })
}

data "aws_iam_policy_document" "cluster_assume" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "cluster" {
  name               = "${var.name}-cluster"
  assume_role_policy = data.aws_iam_policy_document.cluster_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "cluster" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSClusterPolicy"
}

# Kubernetes Secrets are encrypted with OUR key (envelope encryption) — on top of EBS/etcd encryption at rest.
resource "aws_kms_key" "secrets" {
  #checkov:skip=CKV2_AWS_64:default key policy (account root → IAM policies); EKS uses it through the cluster role
  description             = "${var.name}: Kubernetes Secrets envelope encryption"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/${var.name}-k8s-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

# Create the log group ourselves (retention!) before EKS creates one that keeps logs forever.
resource "aws_cloudwatch_log_group" "cluster" {
  #checkov:skip=CKV_AWS_158:CloudWatch Logs default encryption; a CMK adds a key policy for the logs service — revisit with ADR-030 triggers
  #checkov:skip=CKV_AWS_338:90 days in CloudWatch; long-term audit retention is the org log archive (export), not this group
  name              = "/aws/eks/${var.name}/cluster"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

resource "aws_eks_cluster" "this" {
  #checkov:skip=CKV_AWS_37:api, audit, authenticator are enabled; controllerManager/scheduler logs are enabled during incidents only (cost)
  name                          = var.name
  version                       = var.kubernetes_version
  role_arn                      = aws_iam_role.cluster.arn
  enabled_cluster_log_types     = ["api", "audit", "authenticator"]
  bootstrap_self_managed_addons = false # the add-ons below are EKS add-ons, owned by this module
  deletion_protection           = var.deletion_protection

  vpc_config {
    subnet_ids              = var.subnet_ids
    endpoint_private_access = true
    endpoint_public_access  = length(var.public_access_cidrs) > 0
    public_access_cidrs     = length(var.public_access_cidrs) > 0 ? var.public_access_cidrs : null
  }

  access_config {
    authentication_mode                         = "API" # access entries only; no aws-auth ConfigMap
    bootstrap_cluster_creator_admin_permissions = false # whoever runs Terraform is NOT silently cluster-admin
  }

  encryption_config {
    resources = ["secrets"]
    provider {
      key_arn = aws_kms_key.secrets.arn
    }
  }

  # STANDARD: the cluster is upgraded (by us) before standard support ends; EXTENDED would keep an old
  # version running for a per-hour surcharge — a decision, not a default (34.5 upgrade runbook).
  upgrade_policy {
    support_type = "STANDARD"
  }

  tags       = local.tags
  depends_on = [aws_iam_role_policy_attachment.cluster, aws_cloudwatch_log_group.cluster]
}

# ------------------------------------------------------------------------------------------------ nodes
data "aws_iam_policy_document" "node_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "node" {
  name               = "${var.name}-node"
  assume_role_policy = data.aws_iam_policy_document.node_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy",
    "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy", # VPC CNI on the node role; move to Pod Identity when it grows
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryPullOnly",
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore", # Session Manager instead of SSH keys
  ])
  role       = aws_iam_role.node.name
  policy_arn = each.value
}

resource "aws_launch_template" "node" {
  name_prefix            = "${var.name}-node-"
  update_default_version = true

  # IMDSv2 only, and hop limit 1: a PROCESS IN A POD cannot reach the instance metadata service, so it cannot
  # borrow the node role's credentials. Pods get their own (Pod Identity) or none.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.node_disk_gib
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags          = merge(local.tags, { Name = "${var.name}-node" })
  }
  tags = local.tags
}

resource "aws_eks_node_group" "general" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "general"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = var.subnet_ids
  ami_type        = "AL2023_x86_64_STANDARD"
  capacity_type   = "ON_DEMAND"
  instance_types  = var.node_instance_types

  scaling_config {
    min_size     = var.node_min
    max_size     = var.node_max
    desired_size = var.node_min
  }

  update_config {
    max_unavailable = 1 # node by node; the PodDisruptionBudgets (ADR-028) decide which pods may move
  }

  launch_template {
    id      = aws_launch_template.node.id
    version = aws_launch_template.node.latest_version
  }

  labels = { "shopflow/node-group" = "general" }
  tags   = local.tags

  lifecycle {
    # a node autoscaler (or a person in an incident) changes desired_size; Terraform must not fight it
    ignore_changes = [scaling_config[0].desired_size]
  }
  depends_on = [aws_iam_role_policy_attachment.node]
}

# ------------------------------------------------------------------------------------------------ add-ons
locals {
  addons = {
    "vpc-cni"                = jsonencode({ enableNetworkPolicy = "true" }) # NetworkPolicies (ADR-028) are enforced
    "coredns"                = null
    "kube-proxy"             = null
    "eks-pod-identity-agent" = null
  }
}

# The version EKS recommends for THIS Kubernetes version, read at plan time: pinned in the plan, and it moves
# only when kubernetes_version moves — upgrades of control plane and add-ons happen in one reviewed change.
data "aws_eks_addon_version" "this" {
  for_each           = local.addons
  addon_name         = each.key
  kubernetes_version = aws_eks_cluster.this.version
  most_recent        = false
}

resource "aws_eks_addon" "this" {
  for_each                    = local.addons
  cluster_name                = aws_eks_cluster.this.name
  addon_name                  = each.key
  addon_version               = data.aws_eks_addon_version.this[each.key].version
  configuration_values        = each.value
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  tags                        = local.tags
  # coredns needs nodes to become healthy
  depends_on = [aws_eks_node_group.general]
}

# ------------------------------------------------------------------------------------------------ access
# Who may use the Kubernetes API, as IAM principals → EKS access policies. Nothing else (no aws-auth).
resource "aws_eks_access_entry" "admin" {
  for_each      = toset(var.admin_role_arns)
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
  tags          = local.tags
}

resource "aws_eks_access_policy_association" "admin" {
  for_each      = toset(var.admin_role_arns)
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = aws_eks_access_entry.admin[each.key].principal_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
  access_scope {
    type = "cluster"
  }
}

# The deploy role (CI/CD, Part 35): admin INSIDE the application namespaces only — it can apply ShopFlow's
# Deployments, Services, NetworkPolicies, Roles; it cannot touch kube-system, nodes or other namespaces.
resource "aws_eks_access_entry" "deploy" {
  count         = var.deploy_role_arn == null ? 0 : 1
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = var.deploy_role_arn
  tags          = local.tags
}

resource "aws_eks_access_policy_association" "deploy" {
  count         = var.deploy_role_arn == null ? 0 : 1
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = aws_eks_access_entry.deploy[0].principal_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAdminPolicy"
  access_scope {
    type       = "namespace"
    namespaces = var.deploy_namespaces
  }
}
