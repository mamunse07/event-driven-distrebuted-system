# Part 34.5 — one ShopFlow environment = this composition of modules. environments/staging and
# environments/production call it with different VALUES; the SHAPE is identical, so staging tests what
# production will run (the same Kubernetes version, engines, ports, names), only smaller.

locals {
  name = "shopflow-${var.environment}"
  tags = { environment = var.environment }
}

module "network" {
  source              = "../network"
  name                = local.name
  region              = var.region
  cidr                = var.vpc_cidr
  azs                 = var.azs
  nat_mode            = var.nat_mode
  interface_endpoints = var.interface_endpoints
  tags                = local.tags
}

module "eks" {
  source              = "../eks"
  name                = local.name
  kubernetes_version  = var.kubernetes_version
  subnet_ids          = module.network.app_subnet_ids
  public_access_cidrs = var.api_public_access_cidrs
  node_instance_types = var.node_instance_types
  node_min            = var.node_min
  node_max            = var.node_max
  admin_role_arns     = var.admin_role_arns
  deploy_role_arn     = var.deploy_role_arn
  deletion_protection = var.deletion_protection
  tags                = local.tags
}

module "data_stores" {
  source                       = "../data-stores"
  name                         = local.name
  environment                  = var.environment
  vpc_id                       = module.network.vpc_id
  data_subnet_ids              = module.network.data_subnet_ids
  client_security_group_id     = module.eks.cluster_security_group_id
  ha                           = var.ha
  deletion_protection          = var.deletion_protection
  postgres_version             = var.postgres_version
  postgres_core_instance_class = var.postgres_core_instance_class
  kafka_instance_type          = var.kafka_instance_type
  mq_instance_type             = var.mq_instance_type
  redis_node_type              = var.redis_node_type
  redis_auth_token             = var.redis_auth_token
  redis_auth_version           = var.redis_auth_version
  backup_account_id            = var.backup_account_id
  tags                         = local.tags
}

# Part 37: daily recovery points, copied to the backup account's locked vault in the DR region (production)
module "backup" {
  source            = "../backup"
  name              = local.name
  resource_arns     = module.data_stores.postgres_backup_arns
  copy_to_vault_arn = var.backup_copy_vault_arn
  tags              = local.tags
}

module "dns" {
  source               = "../dns"
  environment          = var.environment
  vpc_id               = module.network.vpc_id
  postgres_core_writer = module.data_stores.postgres_core_writer
  postgres_core_reader = module.data_stores.postgres_core_reader
  postgres_standard    = module.data_stores.postgres_standard
  rabbitmq_host        = module.data_stores.rabbitmq_host
  redis_primary        = module.data_stores.redis_primary
  kafka_brokers        = module.data_stores.kafka_brokers_tls
  kafka_broker_count   = length(var.azs) # one broker per AZ (data-stores)
  tags                 = local.tags
}

module "secrets" {
  source                     = "../workload-secrets"
  environment                = var.environment
  services                   = var.services
  extra_readable_secret_arns = [module.data_stores.redis_auth_secret_arn]
  extra_kms_key_arns         = [module.data_stores.kms_key_arn]
  replica_region             = var.dr_region
  tags                       = local.tags
}

# IAM for the in-cluster add-ons (installed from Helm charts, outside Terraform — 34.6)
module "identities" {
  source       = "../workload-identity"
  cluster_name = module.eks.cluster_name
  cluster_arn  = module.eks.cluster_arn
  identities = {
    aws-load-balancer-controller = {
      namespace       = "kube-system"
      service_account = "aws-load-balancer-controller"
      # the controller's published policy, pinned to the chart version we install (v2.17.1)
      policy_json = file("${path.module}/../../policies/aws-load-balancer-controller-v2.17.1.json")
    }
    external-secrets = {
      namespace       = "external-secrets"
      service_account = "external-secrets"
      policy_json     = module.secrets.reader_policy_json
    }
  }
  tags = local.tags
}
