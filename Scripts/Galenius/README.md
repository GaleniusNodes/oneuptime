# Galenius Uptime releases

Push work in progress to `galenius/community-features`. Push a reviewed
release commit to `galenius/production` to build the stack. Both branches
run tests and build Community images. A passing production run publishes a
release for `uptime.galeniusnodes.com` and updates the manifest on
`galenius/deploy-state` after all image archives and the chart are available.
The first v3 promotion requires the manual confirmation below.

Pull requests targeting `galenius/production` run the Galenius Community
checks on Blacksmith. They compile and test the dashboard, exercise the
Rust services and PostgreSQL migrations, validate the chart and rollout
scripts, and build the five Linux images locally on the runners. Pull
request jobs cannot publish images or update the deployment channel.
Other branches keep their upstream pull request triggers.

Set Community options on the services that use them through
`app.extraEnv` and `worker.extraEnv`. For credentials, use a Kubernetes Secret with
`valueFrom.secretKeyRef`. The Compose stack passes these settings only to
the app and the worker services that extend it.

The legacy v2 manifest lists `app`, `nginx`, `probe` and `runner` under
both `images` and `archives`. The v3 manifest adds `browser-runner` to
both maps. Its image is pinned to a digest in
`ghcr.io/galeniusnodes/uptime-browser-runner`, and its archive is published
as `uptime-browser-runner.tar.part-NN` files. The OneUptime 18.8 Rust probe
uses this sidecar for synthetic browser checks. Both scripts accept v2 and v3.

Each K3s node runs `galenius-uptime-images.timer`. The service checks the
archive checksums, imports the verified image digests, and records the commit
on its Node. The rollout timer on `oneuptime-01` waits for every schedulable
node to be Ready with that commit. It carries forward the existing Helm values
and applies the Galenius theme. Helm rolls failed upgrades back. A rollout
that fails the workload or public endpoint checks rolls back to the last
Helm revision and records the failed commit in
`/var/lib/galenius-uptime/failed`. For v3, the workload checks include
the browser runner's exact digest on the default probe deployment.

## Upgrade from 18.4 to 18.8

1. While `galenius/deploy-state` still serves v2, install the updated
   `stage-images.sh` on every K3s node and the updated `rollout.sh` on
   `oneuptime-01`, each under `/usr/local/lib/galenius-uptime/`. Check the
   staging services and run `rollout.sh --plan` as shown below to verify
   the current v2 release with the new scripts.
2. Schedule a maintenance window, back up PostgreSQL and ClickHouse, and
   verify that the backups are available for restore. Let the 18.4 workers
   finish their BullMQ jobs in Valkey. Use the queue check in the
   [Helm upgrade notes](../../HelmChart/Public/oneuptime/docs/upgrade-notes.md#upgrade-notes)
   and confirm it returns no pending jobs. The 18.8 workers use PostgreSQL
   for background jobs.
3. With the reviewed 18.8 commit on `galenius/production`, run
   `Galenius Community Release` using `workflow_dispatch` with
   `confirm_upgrade=true`.

   ```sh
   gh workflow run galenius-community-release.yml --repo GaleniusNodes/oneuptime \
     --ref galenius/production -f confirm_upgrade=true
   ```

   The production workflow requires this confirmation until
   `galenius/deploy-state` contains a v3 manifest. After promotion, check
   the staging and rollout services and verify a synthetic browser monitor.

## Verify the release

Check the release and the timers with these commands on the cluster.

```sh
systemctl status galenius-uptime-images.timer galenius-uptime-rollout.timer
journalctl -u galenius-uptime-images.service -u galenius-uptime-rollout.service -n 100
KUBECONFIG=/etc/rancher/k3s/k3s.yaml /usr/local/lib/galenius-uptime/rollout.sh --plan
helm history oneuptime --namespace oneuptime
```

A Helm rollback restores the workload revision. Database migration recovery
uses the PostgreSQL and ClickHouse backups. See the [backup configuration](../../HelmChart/Public/oneuptime/docs/databases.md).
