#!/usr/bin/env bash
# Part 34 lab — the REAL stacks (infrastructure/terraform: bootstrap, environments/production) planned and
# applied against moto, a local emulator of the AWS APIs, instead of an AWS account.
#
#   1  bootstrap: the state bucket (local state); prevent_destroy refuses `destroy`
#   2  production: init against the bucket (S3 backend, use_lockfile) → plan → apply
#   3  the state: what is in it — and what is not (write-only and ephemeral values)
#   4  locking: a second run while the first holds the lock
#   5  drift: a change made by hand in the "console" — which one `plan` sees, which one it cannot see
#   6  refactoring: renaming a resource with and without a `moved` block
#
# moto is an emulator, not AWS: some APIs are missing or partial (listed in the output). What the lab shows:
# the stacks' wiring, the backend, locking, state contents, drift and refactoring — not that AWS accepts
# every argument (tofu validate + the provider schema cover the arguments; tofu test covers the logic).
#
# Needs: tofu (or terraform) with the AWS provider available, python3 with moto[server] and boto3
#        (MOTO_PY=path/to/venv/bin/python), /etc/hosts: 127.0.0.1 moto.lab 000000000000.moto.lab
#        111111111111.moto.lab 222222222222.moto.lab
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
MOTO_PY=${MOTO_PY:-python3}
WORK=${WORK:-$(mktemp -d)}
TOFU=${TOFU:-tofu}
export NO_PROXY="${NO_PROXY:-},127.0.0.1,moto.lab,.moto.lab" no_proxy="${no_proxy:-},127.0.0.1,moto.lab,.moto.lab"
export TF_IN_AUTOMATION=1
say() { printf '\n=== %s\n' "$*"; }
boto() { "$MOTO_PY" - "$@"; }

# ---------------------------------------------------------------------------------------------- emulators
# one moto per account: shared (state bucket) :5000, staging :5001, production :5002
for a in "000000000000 5000" "111111111111 5001" "222222222222 5002"; do
  set -- $a
  if ! curl -s -o /dev/null "http://127.0.0.1:$2/moto-api/"; then
    (MOTO_ACCOUNT_ID=$1 MOTO_IAM_LOAD_MANAGED_POLICIES=true setsid nohup "$MOTO_PY" -m moto.server -H 127.0.0.1 -p "$2" \
      > "$WORK/moto-$2.log" 2>&1 < /dev/null &)
  fi
done
until curl -s -o /dev/null http://127.0.0.1:5002/moto-api/; do sleep 0.5; done
for p in 5000 5001 5002; do curl -s -X POST "http://127.0.0.1:$p/moto-api/reset" >/dev/null; done

# the lab never writes into the repository: copy the stacks, add the override file
mkdir -p "$WORK/tf" && cp -r "$ROOT/infrastructure/terraform/"{bootstrap,modules,environments,policies} "$WORK/tf/"
find "$WORK/tf" -name '.terraform' -prune -exec rm -rf {} +
sed '/^terraform {/,/^}/d; s/@ACCOUNT_PORT@/5000/g' "$ROOT/labs/part-34/moto/moto_override.tf" > "$WORK/tf/bootstrap/moto_override.tf"
sed 's/@ACCOUNT_PORT@/5002/g' "$ROOT/labs/part-34/moto/moto_override.tf" > "$WORK/tf/environments/production/moto_override.tf"

# ---------------------------------------------------------------------------------------------- 1 bootstrap
say "1 bootstrap: the state bucket (account 000000000000)"
cd "$WORK/tf/bootstrap"
$TOFU init -input=false -no-color >/dev/null
$TOFU apply -auto-approve -input=false -no-color -var account_id=000000000000 | grep -E "^Apply|^state_bucket"
echo "--- tofu destroy (the bucket holds every environment's state):"
$TOFU destroy -auto-approve -input=false -no-color -var account_id=000000000000 2>&1 | grep -E "Error|prevent_destroy" | head -3

# ---------------------------------------------------------------------------------------------- 2 production
say "2 production (account 222222222222): init against the state bucket"
cd "$WORK/tf/environments/production"
INIT=(init -input=false -no-color -reconfigure -backend-config=backend.hcl -backend-config=key=production/terraform.tfstate -backend-config=use_lockfile=true)
$TOFU "${INIT[@]}" 2>&1 | grep -E "Error|Forbidden|successfully initialized" | head -3
echo "--- (lab only) the emulator speaks plain HTTP; the bucket policy denies every non-TLS request — removing it here:"
boto <<'EOF'
import boto3
s3 = boto3.client('s3', endpoint_url='http://127.0.0.1:5000', region_name='eu-central-1', aws_access_key_id='lab', aws_secret_access_key='lab')
s3.delete_bucket_policy(Bucket='shopflow-terraform-state-000000000000'); print('bucket policy removed (lab only)')
EOF
$TOFU "${INIT[@]}" 2>&1 | grep -E "Error|successfully initialized" | head -2

# APIs moto does not emulate (or emulates partly): left out with -exclude (OpenTofu ≥ 1.9; everything that
# depends on them is left out too). In AWS none of this is excluded.
EXCLUDE=(
  -exclude=module.shopflow.module.eks.data.aws_eks_addon_version.this        # DescribeAddonVersions: not emulated
  -exclude=module.shopflow.module.eks.aws_eks_access_entry.admin              # access entries: not emulated
  -exclude=module.shopflow.module.eks.aws_eks_access_entry.deploy
  -exclude=module.shopflow.module.identities.aws_eks_pod_identity_association.this  # Pod Identity: not emulated
  -exclude=module.shopflow.module.data_stores.aws_vpc_security_group_ingress_rule.from_cluster  # no cluster SG in moto's EKS
  -exclude=module.shopflow.module.data_stores.aws_msk_configuration.this      # MSK configurations: not emulated
  -exclude=module.shopflow.module.data_stores.aws_mq_broker.this              # DescribeSharedResources: not emulated
  -exclude=module.shopflow.module.data_stores.aws_elasticache_replication_group.this  # cache cluster reads: partial
)
echo "--- plan without exclusions:"
$TOFU plan -input=false -no-color -lock=false 2>&1 | grep -E "^Plan:"
echo "--- plan + apply with the emulator's gaps excluded:"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -out=plan.bin 2>&1 | grep -E "^Plan:|Error"
$TOFU apply -input=false -no-color plan.bin 2>&1 | grep -E "^Apply complete|Error" | head -5
echo "--- in the state now, by type:"
$TOFU state list | sed -E 's/\[.*\]$//; s/^.*\.(aws_[a-z0-9_]+)\..*/\1/; s/^data\..*//' | grep . | sort | uniq -c | sort -rn | awk '{printf "  %3d %s\n", $1, $2}'

echo "--- a plan right after the apply (in AWS: 'No changes'; here: what moto does not store or return):"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock=false 2>&1 | grep -E "^Plan:|^No changes|will be updated|must be replaced" | sed 's/^/  /'

# ---------------------------------------------------------------------------------------------- 3 state contents
say "3 what the state contains (tofu state pull)"
$TOFU state pull > "$WORK/state.json"
boto "$WORK/state.json" <<'EOF'
import json, sys
s = json.load(open(sys.argv[1]))
def find(type_, name):
    for r in s['resources']:
        if r['type'] == type_ and r['name'] == name:
            return r
r = find('aws_secretsmanager_secret_version', 'redis_auth')
a = r['instances'][0]['attributes']
print(f"redis AUTH secret version:  secret_string={a.get('secret_string')!r}  has_secret_string_wo={a.get('has_secret_string_wo')}  (written write-only)")
r = find('aws_secretsmanager_random_password', 'mq_admin')
pw = r['instances'][0]['attributes']['random_password']
print(f"RabbitMQ admin password (data source, no write-only option): in the state, {len(pw)} characters: {pw[:4]}…")
r = find('aws_rds_cluster', 'core')
a = r['instances'][0]['attributes']
print(f"RDS core cluster:           master_password={a.get('master_password')!r}  manage_master_user_password={a.get('manage_master_user_password')}")
print(f"state serial {s['serial']}, {len(s['resources'])} resource blocks, {len(json.dumps(s))//1024} KiB")
EOF

# ---------------------------------------------------------------------------------------------- 4 locking
say "4 locking: a second plan while a first one holds the lock"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock-timeout=0s > "$WORK/first-plan.log" 2>&1 &
FIRST=$!
until "$MOTO_PY" -c "
import boto3,sys
s3=boto3.client('s3',endpoint_url='http://127.0.0.1:5000',region_name='eu-central-1',aws_access_key_id='lab',aws_secret_access_key='lab')
keys=[o['Key'] for o in s3.list_objects_v2(Bucket='shopflow-terraform-state-000000000000').get('Contents',[])]
sys.exit(0 if any(k.endswith('.tflock') for k in keys) else 1)"; do sleep 0.2; done
echo "--- lock object in the bucket while the first plan runs:"
"$MOTO_PY" -c "
import boto3
s3=boto3.client('s3',endpoint_url='http://127.0.0.1:5000',region_name='eu-central-1',aws_access_key_id='lab',aws_secret_access_key='lab')
print('  ', [o['Key'] for o in s3.list_objects_v2(Bucket='shopflow-terraform-state-000000000000')['Contents']])"
echo "--- second plan, -lock-timeout=0s:"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock-timeout=0s 2>&1 | grep -E "Error acquiring|Lock Info|  ID:|  Path:|  Operation:|  Who:" | head -6
wait $FIRST; echo "--- first plan: exit $? ($(grep -cE '^(No changes|Plan:)' "$WORK/first-plan.log") result line)"

# ---------------------------------------------------------------------------------------------- 5 drift
say "5 drift: two changes by hand, outside Terraform"
echo "--- before: tofu plan -refresh-only -detailed-exitcode:"
$TOFU plan -refresh-only -input=false -no-color "${EXCLUDE[@]}" -detailed-exitcode -lock=false > "$WORK/before.log" 2>&1; echo "  exit code $? ($(grep -cE 'has changed' "$WORK/before.log") objects changed outside OpenTofu)"
boto <<'EOF'
import boto3
ec2 = boto3.client('ec2', endpoint_url='http://127.0.0.1:5002', region_name='eu-central-1', aws_access_key_id='lab', aws_secret_access_key='lab')
vpc = ec2.describe_vpcs(Filters=[{'Name': 'tag:Name', 'Values': ['shopflow-production']}])['Vpcs'][0]['VpcId']
ec2.modify_vpc_attribute(VpcId=vpc, EnableDnsHostnames={'Value': False})
print('a) VPC: enable_dns_hostnames switched off (an attribute Terraform manages)')
sg = ec2.describe_security_groups(Filters=[{'Name': 'group-name', 'Values': ['shopflow-production-postgres']}])['SecurityGroups'][0]['GroupId']
ec2.authorize_security_group_ingress(GroupId=sg, IpPermissions=[{'IpProtocol': 'tcp', 'FromPort': 5432, 'ToPort': 5432, 'IpRanges': [{'CidrIp': '0.0.0.0/0', 'Description': 'debugging, remove later'}]}])
print('b) PostgreSQL security group: 0.0.0.0/0 on 5432 added (a NEW rule, no Terraform resource for it)')
EOF
echo "--- tofu plan -refresh-only -detailed-exitcode (compares the state with the real objects; 2 = drift):"
$TOFU plan -refresh-only -input=false -no-color "${EXCLUDE[@]}" -detailed-exitcode -lock=false > "$WORK/drift.log" 2>&1; echo "  exit code $?"
grep -E "has changed|enable_dns_hostnames|0\.0\.0\.0/0|cidr_ipv4" "$WORK/drift.log" | sed 's/^/  /'
echo "--- and what a normal plan would DO about the two changes:"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock=false > "$WORK/fix.log" 2>&1
grep -E 'aws_vpc.this will|store\["postgres"\] will' "$WORK/fix.log" | sed 's/^/  /'
grep -q 'store\["postgres"\] will' "$WORK/fix.log" || echo '  (nothing for the PostgreSQL security group: the 0.0.0.0/0 rule stays)'
echo "--- the PostgreSQL security group's ingress rules, from the API:"
boto <<'EOF'
import boto3
ec2 = boto3.client('ec2', endpoint_url='http://127.0.0.1:5002', region_name='eu-central-1', aws_access_key_id='lab', aws_secret_access_key='lab')
sg = ec2.describe_security_groups(Filters=[{'Name': 'group-name', 'Values': ['shopflow-production-postgres']}])['SecurityGroups'][0]
for p in sg['IpPermissions']:
    print('  ', p['FromPort'], [r['CidrIp'] for r in p.get('IpRanges', [])], [g['GroupId'] for g in p.get('UserIdGroupPairs', [])])
EOF

# ---------------------------------------------------------------------------------------------- 6 refactoring
say "6 refactoring: rename aws_route_table.data → aws_route_table.isolated (modules/network)"
N="$WORK/tf/modules/network/main.tf"
cp "$N" "$N.orig"
sed -i 's/resource "aws_route_table" "data"/resource "aws_route_table" "isolated"/; s/aws_route_table\.data\.id/aws_route_table.isolated.id/g' "$N"
echo "--- without a moved block:"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock=false 2>&1 | grep -E "^Plan:|aws_route_table\.(data|isolated) (will|must)" | sed 's/^/  /'
cat >> "$N" <<'EOF'

moved {
  from = aws_route_table.data
  to   = aws_route_table.isolated
}
EOF
echo "--- with a moved block:"
$TOFU plan -input=false -no-color "${EXCLUDE[@]}" -lock=false 2>&1 | grep -E "^Plan:|has moved to" | sed 's/^/  /'
mv "$N.orig" "$N"

say "done — work directory: $WORK"
