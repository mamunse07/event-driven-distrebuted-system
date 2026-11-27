# ShopFlow production — VALUES only; the shape is modules/environment. Nothing secret belongs in this file.
account_id          = "222222222222"
vpc_cidr            = "10.0.0.0/16" # the production overlay's NetworkPolicies assume this layout
nat_mode            = "one_per_az"
interface_endpoints = ["ecr.api", "ecr.dkr", "sts", "secretsmanager"]
kubernetes_version  = "1.34"
node_instance_types = ["m7i.large"]
node_min            = 3 # one per AZ; requests of Part 32's manifests + headroom for a rollout surge
node_max            = 9
admin_role_arns     = ["arn:aws:iam::222222222222:role/platform-admin"]
deploy_role_arn     = "arn:aws:iam::222222222222:role/shopflow-deploy" # Part 35
ha                  = true
deletion_protection = true
postgres_version    = "16.10"
kafka_instance_type = "kafka.m7g.large"
mq_instance_type    = "mq.m5.large"
redis_node_type     = "cache.m7g.large"
# Part 37: backups copied to the backup account's locked vault in eu-west-1 (environments/backup)
backup_account_id     = "333333333333"
backup_copy_vault_arn = "arn:aws:backup:eu-west-1:333333333333:backup-vault:shopflow-dr"
dr_region             = "eu-west-1" # secret replicas (runbook dr-region-loss)
