# Part 34.2 — the VPC: three tiers × three availability zones.
#
#   public  /22 × 3   ALB (target-type ip) and NAT gateways. Nothing else gets a public route.
#   app     /20 × 3   EKS nodes AND pods (VPC CNI gives every pod a VPC address — hence /20: 4 091 usable each)
#   data    /22 × 3   RDS, Amazon MQ, MSK, ElastiCache. No route to the internet at all.
#
# With cidr 10.0.0.0/16 the tiers aggregate to 10.0.0.0/20 (public) and 10.0.32.0/20 (data): the CIDRs the
# Kubernetes production overlay's NetworkPolicies use (infrastructure/k8s/overlays/production/network.yaml).
# tests/network.tftest.hcl checks that contract.

locals {
  az_count = length(var.azs)
  public   = { for i, az in var.azs : az => cidrsubnet(var.cidr, 6, i) }     # 10.0.0.0/22, 10.0.4.0/22, 10.0.8.0/22
  data     = { for i, az in var.azs : az => cidrsubnet(var.cidr, 6, 8 + i) } # 10.0.32.0/22, …
  app      = { for i, az in var.azs : az => cidrsubnet(var.cidr, 4, 4 + i) } # 10.0.64.0/20, 10.0.80.0/20, 10.0.96.0/20
  # one NAT gateway per AZ (an AZ outage takes only its own egress) or one for all (staging: cheaper)
  nat_azs = var.nat_mode == "one_per_az" ? var.azs : [var.azs[0]]
  # which NAT gateway (by AZ) each AZ's app tier leaves through
  egress_nat_az = { for az in var.azs : az => contains(local.nat_azs, az) ? az : local.nat_azs[0] }
  tags          = merge(var.tags, { "shopflow:network" = var.name })
}

resource "aws_vpc" "this" {
  cidr_block           = var.cidr
  enable_dns_support   = true
  enable_dns_hostnames = true # needed for interface endpoints' private DNS and the private hosted zone
  tags                 = merge(local.tags, { Name = var.name })
}

# Nothing may use the default security group (it allows all traffic between its members).
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-default-unused" })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = var.name })
}

# ------------------------------------------------------------------------------------------------ subnets
resource "aws_subnet" "public" {
  for_each                = local.public
  vpc_id                  = aws_vpc.this.id
  availability_zone       = each.key
  cidr_block              = each.value
  map_public_ip_on_launch = false # the ALB and NAT get their addresses explicitly; no instance does
  tags = merge(local.tags, {
    Name                     = "${var.name}-public-${each.key}"
    tier                     = "public"
    "kubernetes.io/role/elb" = "1" # AWS Load Balancer Controller: internet-facing ALBs go here
  })
}

resource "aws_subnet" "app" {
  for_each          = local.app
  vpc_id            = aws_vpc.this.id
  availability_zone = each.key
  cidr_block        = each.value
  tags = merge(local.tags, {
    Name                              = "${var.name}-app-${each.key}"
    tier                              = "app"
    "kubernetes.io/role/internal-elb" = "1" # internal ALBs/NLBs, if a Service ever asks for one
  })
}

resource "aws_subnet" "data" {
  for_each          = local.data
  vpc_id            = aws_vpc.this.id
  availability_zone = each.key
  cidr_block        = each.value
  tags              = merge(local.tags, { Name = "${var.name}-data-${each.key}", tier = "data" })
}

# ------------------------------------------------------------------------------------------------ egress
resource "aws_eip" "nat" {
  for_each = toset(local.nat_azs)
  domain   = "vpc"
  tags     = merge(local.tags, { Name = "${var.name}-nat-${each.key}" })
}

resource "aws_nat_gateway" "this" {
  for_each      = toset(local.nat_azs)
  allocation_id = aws_eip.nat[each.key].id
  subnet_id     = aws_subnet.public[each.key].id
  tags          = merge(local.tags, { Name = "${var.name}-${each.key}" })
  depends_on    = [aws_internet_gateway.this]
}

# ------------------------------------------------------------------------------------------------ routes
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-public" })
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

# one route table per AZ for the app tier: each AZ leaves through its own NAT gateway (when there is one)
resource "aws_route_table" "app" {
  for_each = toset(var.azs)
  vpc_id   = aws_vpc.this.id
  tags     = merge(local.tags, { Name = "${var.name}-app-${each.key}" })
}

resource "aws_route" "app_nat" {
  for_each               = toset(var.azs)
  route_table_id         = aws_route_table.app[each.key].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.this[local.egress_nat_az[each.key]].id
}

resource "aws_route_table_association" "app" {
  for_each       = aws_subnet.app
  subnet_id      = each.value.id
  route_table_id = aws_route_table.app[each.key].id
}

# the data tier has a route table with NO default route: a compromised data store cannot call out
resource "aws_route_table" "data" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-data" })
}

resource "aws_route_table_association" "data" {
  for_each       = aws_subnet.data
  subnet_id      = each.value.id
  route_table_id = aws_route_table.data.id
}

# ------------------------------------------------------------------------------------------------ endpoints
# S3 gateway endpoint: free, and ECR image layers come from S3 — pulls stop paying NAT data processing.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = concat([for rt in aws_route_table.app : rt.id], [aws_route_table.data.id])
  tags              = merge(local.tags, { Name = "${var.name}-s3" })
}

resource "aws_security_group" "endpoints" {
  count       = length(var.interface_endpoints) > 0 ? 1 : 0
  name        = "${var.name}-vpc-endpoints"
  description = "HTTPS from inside the VPC to the interface endpoints"
  vpc_id      = aws_vpc.this.id
  tags        = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "endpoints_https" {
  count             = length(var.interface_endpoints) > 0 ? 1 : 0
  security_group_id = aws_security_group.endpoints[0].id
  description       = "HTTPS from the VPC"
  cidr_ipv4         = var.cidr
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# Interface endpoints (ECR API/DKR, STS for Pod Identity, Secrets Manager, …): traffic stays in the VPC.
# Each costs per AZ-hour; worth it when NAT data-processing for that traffic costs more, or for compliance.
resource "aws_vpc_endpoint" "interface" {
  for_each            = toset(var.interface_endpoints)
  vpc_id              = aws_vpc.this.id
  service_name        = "com.amazonaws.${var.region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  private_dns_enabled = true
  subnet_ids          = [for s in aws_subnet.app : s.id]
  security_group_ids  = [aws_security_group.endpoints[0].id]
  tags                = merge(local.tags, { Name = "${var.name}-${each.key}" })
}

# ------------------------------------------------------------------------------------------------ flow logs
resource "aws_cloudwatch_log_group" "flow" {
  count             = var.flow_logs ? 1 : 0
  name              = "/shopflow/${var.name}/vpc-flow-logs"
  retention_in_days = var.flow_log_retention_days
  kms_key_id        = var.logs_kms_key_arn
  tags              = local.tags
}

data "aws_iam_policy_document" "flow_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["vpc-flow-logs.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "flow_write" {
  count = var.flow_logs ? 1 : 0
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.flow[0].arn}:*"]
  }
}

resource "aws_iam_role" "flow" {
  count              = var.flow_logs ? 1 : 0
  name               = "${var.name}-vpc-flow-logs"
  assume_role_policy = data.aws_iam_policy_document.flow_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy" "flow" {
  count  = var.flow_logs ? 1 : 0
  role   = aws_iam_role.flow[0].id
  policy = data.aws_iam_policy_document.flow_write[0].json
}

resource "aws_flow_log" "this" {
  count           = var.flow_logs ? 1 : 0
  vpc_id          = aws_vpc.this.id
  traffic_type    = "REJECT" # what the security groups and NACLs refused: cheap, and what an investigation needs first
  iam_role_arn    = aws_iam_role.flow[0].arn
  log_destination = aws_cloudwatch_log_group.flow[0].arn
  tags            = local.tags
}
