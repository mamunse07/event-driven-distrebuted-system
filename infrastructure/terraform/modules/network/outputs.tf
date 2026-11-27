output "vpc_id" { value = aws_vpc.this.id }
output "vpc_cidr" { value = aws_vpc.this.cidr_block }

output "public_subnet_ids" { value = [for az in var.azs : aws_subnet.public[az].id] }
output "app_subnet_ids" { value = [for az in var.azs : aws_subnet.app[az].id] }
output "data_subnet_ids" { value = [for az in var.azs : aws_subnet.data[az].id] }

output "public_subnet_cidrs" { value = [for az in var.azs : local.public[az]] }
output "app_subnet_cidrs" { value = [for az in var.azs : local.app[az]] }
output "data_subnet_cidrs" { value = [for az in var.azs : local.data[az]] }

# The aggregates the Kubernetes NetworkPolicies use (production overlay): keep them stable.
output "public_tier_cidr" { value = cidrsubnet(var.cidr, 4, 0) }
output "data_tier_cidr" { value = cidrsubnet(var.cidr, 4, 2) }

output "nat_gateway_count" { value = length(aws_nat_gateway.this) }
output "egress_nat_az" {
  description = "AZ → the AZ of the NAT gateway its app subnet uses"
  value       = local.egress_nat_az
}
