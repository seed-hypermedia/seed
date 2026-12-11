#!/usr/bin/env bash
# Prints `<image>=true|false` for each dev Docker image: whether anything the image is built from differs between
# the base commit (first argument) and HEAD. With no base commit, or one that is not in this clone, every image
# counts as changed, so a manual run or a rewritten history publishes everything.
#
# Keep each list in step with what the image's Dockerfile copies.
set -euo pipefail

base="${1:-}"

workflow=(.github/workflows/dev-docker-images.yml .github/scripts/dev-image-changes.sh)
go_sources=(backend go.mod go.sum)
js_workspace=(frontend/packages frontend/apps/emails patches package.json pnpm-lock.yaml pnpm-workspace.yaml)

image_paths() {
  case "$1" in
    site) echo "${go_sources[@]}" monitoring ;;
    relayd | monitord) echo "${go_sources[@]}" ;;
    web) echo frontend/apps/web "${js_workspace[@]}" ;;
    notify) echo frontend/apps/notify "${js_workspace[@]}" ;;
    agents) echo apps frontend/packages/shared frontend/packages/client ;;
  esac
}

compare=false
if [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
  compare=true
fi

for image in site relayd monitord web notify agents; do
  changed=true
  if [ "$compare" = true ]; then
    # shellcheck disable=SC2046
    if git diff --quiet "$base" HEAD -- "${workflow[@]}" $(image_paths "$image"); then
      changed=false
    fi
  fi
  echo "$image=$changed"
done
