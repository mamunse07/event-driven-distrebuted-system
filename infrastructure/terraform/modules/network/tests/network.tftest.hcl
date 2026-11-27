# Part 34 — `tofu test` (or `terraform test`) with a MOCK provider: no AWS account, no credentials.
# The provider is never called; computed attributes get generated values. What this proves: the module's
# logic (CIDR layout, counts, tags, routing choices) — not that AWS accepts every argument.

mock_provider "aws" {
  # the provider still validates arguments: generated JSON must at least be a JSON object
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  # …and ARNs must look like ARNs where another argument validates them
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:111111111111:log-group:mock" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
}

variables {
  name   = "shopflow-test"
  region = "eu-central-1"
  cidr   = "10.0.0.0/16"
  azs    = ["eu-central-1a", "eu-central-1b", "eu-central-1c"]
}

run "tiers_match_the_kubernetes_network_policies" {
  command = apply

  assert {
    condition     = output.public_tier_cidr == "10.0.0.0/20" && output.data_tier_cidr == "10.0.32.0/20"
    error_message = "production overlay NetworkPolicies assume public 10.0.0.0/20 and data 10.0.32.0/20"
  }
  assert {
    condition     = output.public_subnet_cidrs == ["10.0.0.0/22", "10.0.4.0/22", "10.0.8.0/22"]
    error_message = "public subnets must be /22s inside the public tier"
  }
  assert {
    condition     = output.data_subnet_cidrs == ["10.0.32.0/22", "10.0.36.0/22", "10.0.40.0/22"]
    error_message = "data subnets must be /22s inside the data tier"
  }
  assert {
    condition     = output.app_subnet_cidrs == ["10.0.64.0/20", "10.0.80.0/20", "10.0.96.0/20"]
    error_message = "app subnets (nodes AND pods) must be /20s"
  }
}

run "one_nat_per_az_and_each_az_uses_its_own" {
  command = apply

  assert {
    condition     = output.nat_gateway_count == 3
    error_message = "production: one NAT gateway per AZ"
  }
  assert {
    condition     = alltrue([for az in var.azs : output.egress_nat_az[az] == az])
    error_message = "an AZ must not send its egress through another AZ's NAT gateway"
  }
}

run "subnet_tags_for_the_load_balancer_controller" {
  command = plan

  assert {
    condition     = alltrue([for s in aws_subnet.public : s.tags["kubernetes.io/role/elb"] == "1"])
    error_message = "internet-facing ALBs are placed by the kubernetes.io/role/elb tag"
  }
  assert {
    condition     = alltrue([for s in aws_subnet.data : !contains(keys(s.tags), "kubernetes.io/role/elb")])
    error_message = "no load balancer may land in the data tier"
  }
  assert {
    condition     = alltrue([for s in aws_subnet.public : s.map_public_ip_on_launch == false])
    error_message = "no instance gets a public IP automatically"
  }
}

run "data_tier_has_no_internet_route" {
  command = apply

  # mock IDs are not unique per resource: give the route tables recognisable ones
  override_resource {
    target = aws_route_table.data
    values = { id = "rtb-data" }
  }
  override_resource {
    target = aws_route_table.public
    values = { id = "rtb-public" }
  }

  assert {
    condition = length([for r in aws_route.app_nat : r if r.route_table_id == aws_route_table.data.id]) == 0 && (
    aws_route.public_internet.route_table_id != aws_route_table.data.id)
    error_message = "the data route table must have no default route"
  }
  assert {
    condition     = contains(aws_vpc_endpoint.s3.route_table_ids, aws_route_table.data.id)
    error_message = "the data tier reaches S3 (backups, exports) through the gateway endpoint only"
  }
}

run "staging_single_nat" {
  command = apply
  variables {
    nat_mode = "single"
  }

  assert {
    condition     = output.nat_gateway_count == 1
    error_message = "staging: one NAT gateway"
  }
  assert {
    condition     = toset(values(output.egress_nat_az)) == toset(["eu-central-1a"])
    error_message = "all app route tables use the single NAT gateway"
  }
}

run "rejects_a_vpc_that_is_not_a_slash_16" {
  command = plan
  variables {
    cidr = "10.0.0.0/20"
  }
  expect_failures = [var.cidr]
}
