output "cluster_name" { value = aws_eks_cluster.this.name }
output "cluster_arn" { value = aws_eks_cluster.this.arn }
output "cluster_endpoint" { value = aws_eks_cluster.this.endpoint }

# EKS creates this group and attaches it to the control plane AND (with no custom groups) to the managed nodes —
# so it is also the security group of every pod (VPC CNI without security groups for pods). Data stores allow it.
output "cluster_security_group_id" { value = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id }

output "node_role_arn" { value = aws_iam_role.node.arn }
output "addon_versions" { value = { for k, a in aws_eks_addon.this : k => a.addon_version } }
