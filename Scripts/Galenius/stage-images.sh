#!/usr/bin/env bash
set -euo pipefail
umask 077

repository="GaleniusNodes/oneuptime"
state_dir="${GALENIUS_UPTIME_IMAGE_STATE_DIR:-/var/lib/galenius-uptime-images}"
node="${GALENIUS_UPTIME_NODE:-$(hostname -s)}"
annotation="uptime.galeniusnodes.com/images"

mkdir -p "$state_dir"
exec 9>"$state_dir/lock"
flock -n 9 || exit 0
work="$(mktemp -d "$state_dir/staging.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
trap 'exit 143' TERM

fetch() {
  curl --fail --silent --show-error --location --retry 3 \
    --connect-timeout 10 --max-time 900 "$1" --output "$2"
}

fetch "https://raw.githubusercontent.com/$repository/galenius/deploy-state/release.json" "$work/release.json"
component_list="$(jq -er '
  (if .version == 2 then ["app","nginx","probe","runner"]
   elif .version == 3 then ["app","browser-runner","nginx","probe","runner"]
   else error("unsupported release manifest version") end) as $components |
  select(
    (.commit | test("\\A[0-9a-f]{40}\\z"))
    and (.release == ("galenius-" + .commit))
    and (.images | type == "object" and keys == $components)
    and (.archives | type == "object" and keys == $components)
    and all(.images | to_entries[];
      .key as $key | .value | test("\\Aghcr[.]io/galeniusnodes/uptime-" + $key + "@sha256:[0-9a-f]{64}\\z"))
    and all(.archives | to_entries[];
      .key as $key | .value |
      type == "array" and length > 0 and length <= 10
      and (map(.name) == (map(.name) | sort | unique))
      and all(.name | test("\\Auptime-" + $key + "[.]tar[.]part-[0-9]{2}\\z"))
      and all(.sha256 | test("\\A[0-9a-f]{64}\\z")))
  ) | $components | join(" ")
' "$work/release.json")"
read -r -a components <<< "$component_list"
commit="$(jq -er .commit "$work/release.json")"
tag="galenius-$commit"

has_image() {
  k3s ctr --namespace k8s.io images list --quiet | grep -Fx -- "$1" >/dev/null
}

for component in "${components[@]}"; do
  reference="$(jq -er --arg key "$component" '.images[$key]' "$work/release.json")"
  if has_image "$reference"; then continue; fi

  parts=()
  while IFS=$'\t' read -r name checksum; do
    fetch "https://github.com/$repository/releases/download/$tag/$name" "$work/$name"
    printf '%s  %s\n' "$checksum" "$work/$name" | sha256sum --check --status
    parts+=("$work/$name")
  done < <(jq -r --arg key "$component" '.archives[$key][] | [.name,.sha256] | @tsv' "$work/release.json")

  cat -- "${parts[@]}" | k3s ctr --namespace k8s.io images import \
    --base-name "${reference%@*}" --digests --local --platform linux/amd64 -
  has_image "$reference"
  rm -f -- "${parts[@]}"
done

current="$(kubectl get node "$node" --output json | jq -r --arg annotation "$annotation" '.metadata.annotations[$annotation] // ""')"
if [[ "$current" != "$commit" ]]; then
  kubectl annotate node "$node" --overwrite "$annotation=$commit"
fi
