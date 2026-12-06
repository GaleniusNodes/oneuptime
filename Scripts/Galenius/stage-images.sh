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
jq -e '
  .version == 2
  and (.commit | test("^[0-9a-f]{40}$"))
  and (.release == ("galenius-" + .commit))
  and (.images | keys == ["app","nginx","probe","runner"])
  and (.archives | keys == ["app","nginx","probe","runner"])
' "$work/release.json" >/dev/null
commit="$(jq -er .commit "$work/release.json")"
tag="galenius-$commit"

has_image() {
  k3s ctr --namespace k8s.io images list --quiet | grep -Fx -- "$1" >/dev/null
}

for component in app nginx probe runner; do
  reference="$(jq -er --arg key "$component" '.images[$key] | select(test("^ghcr[.]io/galeniusnodes/uptime-" + $key + "@sha256:[0-9a-f]{64}$"))' "$work/release.json")"
  if has_image "$reference"; then continue; fi

  jq -e --arg key "$component" '
    .archives[$key] | length > 0 and length <= 10
    and (map(.name) == (map(.name) | sort | unique))
    and all(.name | test("^uptime-" + $key + "[.]tar[.]part-[0-9]{2}$"))
    and all(.sha256 | test("^[0-9a-f]{64}$"))
  ' "$work/release.json" >/dev/null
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
