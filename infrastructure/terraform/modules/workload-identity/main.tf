# Part 34.3 — IAM for pods: EKS Pod Identity. One IAM role per (namespace, ServiceAccount); the EKS Pod Identity
# agent hands the pod short-lived credentials for exactly that role. No node-role credentials for pods (the
# node's IMDS hop limit is 1, modules/eks), no long-lived access keys anywhere.
#
#   identities = {
#     external-secrets = { namespace = "external-secrets", service_account = "external-secrets", policy_json = … }
#   }

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
    # Only pods of THIS cluster: the Pod Identity agent tags every session with eks-cluster-arn (and the
    # namespace, ServiceAccount, pod). Without this, an association in another cluster could use the role.
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/eks-cluster-arn"
      values   = [var.cluster_arn]
    }
  }
}

resource "aws_iam_role" "this" {
  for_each             = var.identities
  name                 = "${var.cluster_name}-${each.key}"
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
  tags                 = merge(var.tags, { "shopflow:workload" = "${each.value.namespace}/${each.value.service_account}" })
}

resource "aws_iam_policy" "this" {
  for_each = var.identities
  name     = "${var.cluster_name}-${each.key}"
  policy   = each.value.policy_json
  tags     = var.tags
}

resource "aws_iam_role_policy_attachment" "this" {
  for_each   = var.identities
  role       = aws_iam_role.this[each.key].name
  policy_arn = aws_iam_policy.this[each.key].arn
}

resource "aws_eks_pod_identity_association" "this" {
  for_each        = var.identities
  cluster_name    = var.cluster_name
  namespace       = each.value.namespace
  service_account = each.value.service_account
  role_arn        = aws_iam_role.this[each.key].arn
  tags            = var.tags
}
