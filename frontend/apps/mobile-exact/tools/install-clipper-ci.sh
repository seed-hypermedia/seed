#!/bin/bash
# Install the poller in the signed-in Clipper account that can export the Seed archive.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$HOME/.local/share/seed-exact-ci"
label=org.seedhypermedia.seed-exact-testflight
bun=${BUN:-$(command -v bun)}
expected=$("$bun" -p 'require("./package.json").packageManager')
[[ "bun@$("$bun" --version)" == "$expected" ]] || { echo "Set BUN to the executable for $expected" >&2; exit 2; }
gh api repos/seed-hypermedia/seed --silent
test -r "$HOME/.config/secrets/appstoreconnect-mintter-seed/key.json"
mkdir -p "$root" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/SeedExact"
if [[ ! -d "$root/seed/.git" ]]; then
  git clone --filter=blob:none --sparse --single-branch --branch main https://github.com/seed-hypermedia/seed.git "$root/seed"
  git -C "$root/seed" sparse-checkout set frontend/apps/mobile-exact .github/workflows
fi
if [[ ! -d "$root/exact/.git" ]]; then
  git init --quiet "$root/exact"
  git -C "$root/exact" remote add origin https://github.com/expo/exact.git
  pin=$(cat exact.rev)
  git -C "$root/exact" fetch --depth=1 origin "$pin"
  git -C "$root/exact" checkout --detach FETCH_HEAD
fi
install -m 755 tools/clipper-deploy.py "$root/worker.py"
plist="$HOME/Library/LaunchAgents/$label.plist"
python3 - "$plist" "$label" "$root" "$bun" <<'PY'
import os, plistlib, sys
from pathlib import Path
path, label, root, bun = sys.argv[1:]
home = Path.home()
logs = home / "Library/Logs/SeedExact"
config = {
    "Label": label, "ProgramArguments": ["/usr/bin/python3", f"{root}/worker.py"],
    "WorkingDirectory": root, "RunAtLoad": True, "StartInterval": 180,
    "EnvironmentVariables": {
        "BUN": bun, "PATH": f"{Path(bun).parent}:{home}/.cargo/bin:/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    },
    "StandardOutPath": str(logs / "delivery.log"), "StandardErrorPath": str(logs / "delivery.err"),
}
Path(path).write_bytes(plistlib.dumps(config))
PY
domain="gui/$(id -u)"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
launchctl bootstrap "$domain" "$plist"
