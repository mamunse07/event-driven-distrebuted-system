# ShopFlow staging — same shape as production (modules/environment), smaller and cheaper. Not secrets.
account_id          = "111111111111"
vpc_cidr            = "10.1.0.0/16" # never overlaps production: peering/VPN later stays possible
nat_mode            = "single"
interface_endpoints = []
kubernetes_version  = "1.34" # staging leads upgrades: bump here first (34.5 runbook)
node_instance_types = ["m7i.large"]
node_min            = 2
node_max            = 4
admin_role_arns     = ["arn:aws:iam::111111111111:role/platform-admin"]
ha                  = false
deletion_protection = false
postgres_version    = "16.10"
kafka_instance_type = "kafka.t3.small"
mq_instance_type    = "mq.t3.micro"
redis_node_type     = "cache.t4g.small"
