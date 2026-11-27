#!/usr/bin/env bash
# Part 32 lab support — a single-node k3s on THIS lab machine. On your machine, kind/k3d/minikube or k3s from
# get.k3s.io are simpler; nothing below is needed there. What this machine needed, and why:
#   - no Docker Hub: k3s v1.34.3+k3s1 and its airgap images come from the k3s GitHub release (checksums verified);
#     `--docker` makes the kubelet use the local Docker, so the images built in Part 31 run without a registry
#   - the VM lacks CAP_SYS_RESOURCE, so runc cannot LOWER oom_score_adj (the kubelet asks -998 for pod sandboxes):
#     Docker runs every container through ./runc-lab, which clamps negative values to 0 (OOM ordering is lost — lab only)
#   - the VM reports its disk as ~94 % used: with default thresholds the kubelet's image GC deleted every image no pod
#     was using (including the lab's base images) and would evict pods; both thresholds are relaxed
#   - the egress proxy must not see cluster-internal traffic (apiserver → kubelet on 192.0.2.2:10250): NO_PROXY
set -euo pipefail
K3S=${K3S_DIR:-/tmp/claude-0/k3s}
install -m 755 "$(dirname "$0")/runc-lab" /usr/local/bin/runc-lab
mkdir -p /etc/docker
echo '{"runtimes":{"runc-lab":{"path":"/usr/local/bin/runc-lab"}},"default-runtime":"runc-lab"}' > /etc/docker/daemon.json
# (restart dockerd after changing daemon.json)
zstd -dc "$K3S/k3s-airgap-images-amd64.tar.zst" | docker load >/dev/null
NP="${NO_PROXY:-},192.0.2.2,10.42.0.0/16,10.43.0.0/16,.cluster.local,.svc"
NO_PROXY="$NP" no_proxy="$NP" setsid nohup "$K3S/k3s" server --docker --write-kubeconfig-mode 644 \
  --node-name shopflow-node-1 --pause-image rancher/mirrored-pause:3.6 \
  --kubelet-arg=image-gc-high-threshold=100 --kubelet-arg=image-gc-low-threshold=99 \
  --kubelet-arg='eviction-hard=memory.available<200Mi,nodefs.available<2%,imagefs.available<2%' \
  > "$K3S/server.log" 2>&1 < /dev/null &
echo "k3s starting; export KUBECONFIG=/etc/rancher/k3s/k3s.yaml"
