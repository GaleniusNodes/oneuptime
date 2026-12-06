# Galenius Uptime releases

Push work in progress to `galenius/community-features`. Push a reviewed
release commit to `galenius/production` to build the stack and deploy it to
`uptime.galeniusnodes.com`. Both branches run tests and build Community images.
A passing production run publishes a release and updates the manifest on
`galenius/deploy-state` only after all image archives and the chart are available.

Each K3s node runs `galenius-uptime-images.timer`. The service checks the
archive checksums, imports the verified image digests, and records the commit
on its Node. The rollout timer on `oneuptime-01` waits for every schedulable
node to be Ready with that commit. It carries forward the existing Helm values
and applies the Galenius theme. Helm rolls failed upgrades back. A rollout
that fails its public login or favicon check rolls back to the last Helm
revision and records the failed commit in `/var/lib/galenius-uptime/failed`.

Check the release and the timers with these commands on the cluster.

```sh
systemctl status galenius-uptime-images.timer galenius-uptime-rollout.timer
journalctl -u galenius-uptime-images.service -u galenius-uptime-rollout.service -n 100
KUBECONFIG=/etc/rancher/k3s/k3s.yaml /usr/local/lib/galenius-uptime/rollout.sh --plan
helm history oneuptime --namespace oneuptime
```

A Helm rollback restores the workload revision. Database migration recovery
uses the PostgreSQL and ClickHouse backups. See the [backup configuration](../../HelmChart/Public/oneuptime/docs/databases.md).
