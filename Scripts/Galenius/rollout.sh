#!/usr/bin/env bash
set -euo pipefail
umask 077

repository="GaleniusNodes/oneuptime"
namespace="${GALENIUS_UPTIME_NAMESPACE:-oneuptime}"
release_name="${GALENIUS_UPTIME_RELEASE:-oneuptime}"
public_url="${GALENIUS_UPTIME_PUBLIC_URL:-https://uptime.galeniusnodes.com}"
state_dir="${GALENIUS_UPTIME_STATE_DIR:-/var/lib/galenius-uptime}"
pull_secret="${GALENIUS_UPTIME_PULL_SECRET:-}"
plan=false
if [[ "${1:-}" == "--plan" ]]; then plan=true; shift; fi
if [[ "$#" -ne 0 ]]; then
  printf '%s\n' 'Usage: rollout.sh [--plan]' >&2
  exit 2
fi

mkdir -p "$state_dir"
exec 9>"$state_dir/lock"
flock -n 9 || exit 0
scratch="$(mktemp -d "$state_dir/rollout.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
trap 'exit 143' TERM

fetch() {
  curl --fail --silent --show-error --location --retry 3 \
    --connect-timeout 10 --max-time 180 "$1" --output "$2"
}

fetch "https://raw.githubusercontent.com/$repository/galenius/deploy-state/release.json" "$scratch/release.json"
jq -e '
  (if .version == 2 then ["app","nginx","probe","runner"]
   elif .version == 3 then ["app","browser-runner","nginx","probe","runner"]
   else error("unsupported release manifest version") end) as $components |
  (.commit | test("\\A[0-9a-f]{40}\\z"))
  and (.release == ("galenius-" + .commit))
  and (.chart.name | test("\\Aoneuptime-[A-Za-z0-9_.-]+[.]tgz\\z"))
  and (.chart.sha256 | test("\\A[0-9a-f]{64}\\z"))
  and (.images | type == "object" and keys == $components)
  and (.archives | type == "object" and keys == $components)
  and all(.images | to_entries[];
    .key as $key | .value | test("\\Aghcr[.]io/galeniusnodes/uptime-" + $key + "@sha256:[0-9a-f]{64}\\z"))
' "$scratch/release.json" >/dev/null

commit="$(jq -er .commit "$scratch/release.json")"
if [[ "$plan" == false && -f "$state_dir/applied" && "$(cat "$state_dir/applied")" == "$commit" ]]; then
  exit 0
fi
if [[ "$plan" == false && -f "$state_dir/failed" && "$(cat "$state_dir/failed")" == "$commit" ]]; then
  printf 'Release %s failed a previous rollout. Review it before retrying.\n' "$commit" >&2
  exit 1
fi

tag="$(jq -er .release "$scratch/release.json")"
chart="$(jq -er .chart.name "$scratch/release.json")"
checksum="$(jq -er .chart.sha256 "$scratch/release.json")"
fetch "https://github.com/$repository/releases/download/$tag/$chart" "$scratch/$chart"
printf '%s  %s\n' "$checksum" "$scratch/$chart" | sha256sum --check --status

helm get values "$release_name" --namespace "$namespace" --output json > "$scratch/current.json"
jq --arg pull_secret "$pull_secret" --slurpfile current "$scratch/current.json" '
  def brand:
    map(select(.name != "ONEUPTIME_COMMUNITY_BRAND" and .name != "ONEUPTIME_COMMUNITY_HIDE_STATUS_PAGE_CREDIT")) +
    [{name:"ONEUPTIME_COMMUNITY_BRAND",value:"galenius"},
     {name:"ONEUPTIME_COMMUNITY_HIDE_STATUS_PAGE_CREDIT",value:"true"}] |
    if any(.name == "ONEUPTIME_COMMUNITY_AUDIT_HISTORY") then .
    else . + [{name:"ONEUPTIME_COMMUNITY_AUDIT_HISTORY",value:"true"}] end;
  {
    image: {type:"community-edition", pullPolicy:"IfNotPresent", overrides:.images},
    extraEnv: (($current[0].extraEnv // []) | brand)
  } +
  (reduce ["app","worker"][] as $service ({};
     ($current[0][$service].extraEnv // []) as $env |
     if ($env | length) > 0 then . + {($service):{extraEnv:($env | brand)}}
     else . end)) +
  (if $pull_secret != "" then
     {imagePullSecrets:(($current[0].imagePullSecrets // []) + [{name:$pull_secret}] | unique_by(.name))}
   else {} end)
' "$scratch/release.json" > "$scratch/overrides.json"
# Keep existing installation-specific values, including unrelated extraEnv.
helm template "$release_name" "$scratch/$chart" --namespace "$namespace" --is-upgrade \
  -f "$scratch/current.json" -f "$scratch/overrides.json" > "$scratch/rendered.yaml"

if [[ "$plan" == true ]]; then
  printf 'Validated chart and image references for release %s.\n' "$commit"
  exit 0
fi

if [[ -n "$pull_secret" ]]; then
  kubectl --namespace "$namespace" get secret "$pull_secret" --output=name >/dev/null
else
  # Require each schedulable node to stage the exact release before workloads roll.
  ready="$(kubectl get nodes --output json | jq -r --arg commit "$commit" '
    [.items[] | select(.spec.unschedulable != true)] |
    length > 0 and all(
      .metadata.annotations["uptime.galeniusnodes.com/images"] == $commit
      and (.status.conditions | any(.type == "Ready" and .status == "True"))
    )
  ')"
  if [[ "$ready" != true ]]; then
    printf 'Waiting for the HA nodes to stage release %s.\n' "$commit"
    exit 0
  fi
fi

old_revision="$(helm history "$release_name" --namespace "$namespace" --output json |
  jq -er '[.[] | select(.status == "deployed")] | last | .revision')"

if ! helm upgrade "$release_name" "$scratch/$chart" --namespace "$namespace" --reset-values \
  -f "$scratch/current.json" -f "$scratch/overrides.json" \
  --atomic --wait --wait-for-jobs --timeout 25m; then
  printf '%s\n' "$commit" > "$state_dir/failed"
  exit 1
fi

rollback() {
  printf '%s\n' "$commit" > "$state_dir/failed"
  helm rollback "$release_name" "$old_revision" --namespace "$namespace" --wait --timeout 15m
  exit 1
}

browser_runner="$(jq -r '.images["browser-runner"] // ""' "$scratch/release.json")"
for workload in app:app worker:app nginx:nginx global-runner:runner probe-one:probe; do
  name="${workload%:*}"
  expected="$(jq -er --arg key "${workload#*:}" '.images[$key]' "$scratch/release.json")"
  kubectl --namespace "$namespace" rollout status "deployment/$release_name-$name" --timeout=120s || rollback
  kubectl --namespace "$namespace" get "deployment/$release_name-$name" --output json |
    jq -e --arg image "$expected" --arg name "$name" --arg browser_runner "$browser_runner" '
      .spec.template.spec.containers |
      any(.image == $image)
      and ($name != "probe-one" or $browser_runner == "" or
        any(.name == "browser-runner" and .image == $browser_runner))
    ' >/dev/null || rollback
done

if ! curl --fail --silent --show-error --location --retry 5 --retry-all-errors \
  --connect-timeout 10 --max-time 20 "$public_url/accounts/login" --output /dev/null ||
  ! curl --fail --silent --show-error --location --retry 3 \
    --connect-timeout 10 --max-time 20 \
    "$public_url/oneuptime-assets/brand/galenius/galenius-mark-v1.svg" --output /dev/null ||
  ! fetch "$public_url/accounts/env.js" "$scratch/accounts-env.js" ||
  ! grep -Fq 'Galenius Uptime' "$scratch/accounts-env.js"; then
  rollback
fi

printf '%s\n' "$commit" > "$scratch/applied"
mv "$scratch/applied" "$state_dir/applied"
printf 'Galenius Uptime release %s is healthy.\n' "$commit"
