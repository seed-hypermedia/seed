#!/bin/zsh
# Build the Exact iOS app and upload it to TestFlight (internal testing).
#
# Exact builds an .ipa with plain codesign and needs a distribution identity on this Mac. Instead we build
# it unsigned, wrap it in a standard .xcarchive and let `xcodebuild -exportArchive` sign it with Mintter's
# local Apple Distribution identity. The dedicated App Store Connect key authenticates the upload.
#
#   tools/testflight.sh                       # version from VERSION (default 0.1.0), build number from the clock
#   VERSION=0.2.0 BUILD_NUMBER=3 tools/testflight.sh
#   UPLOAD=0 tools/testflight.sh              # sign and export an .ipa only
#
# Needs: a Mintter signing key for team XSKC6RJDD8 and an App Store Connect app record for
# the bundle id in app.json (`app.id`). Logs: target/testflight/*.log.
set -euo pipefail
cd "${0:A:h}/.."
app_dir=$PWD
team=XSKC6RJDD8
key_file="$HOME/.config/secrets/appstoreconnect-mintter-seed/key.json"
xcode_auth=(
  -authenticationKeyPath "$(plutil -extract p8 raw -o - "$key_file")"
  -authenticationKeyID "$(plutil -extract keyId raw -o - "$key_file")"
  -authenticationKeyIssuerID "$(plutil -extract issuerId raw -o - "$key_file")"
)
[[ -r "${xcode_auth[2]}" && -n "${xcode_auth[4]}" && -n "${xcode_auth[6]}" ]] || exit 1
version="${VERSION:-$(bun -p 'require("./package.json").version')}"
build_number="${BUILD_NUMBER:-$(( ($(date +%s) - 1546300800) / 86400 )).$(date -u +%H.%M)}"
bundle_id=$(/usr/bin/python3 -c 'import json;print(json.load(open("app.json"))["app"]["id"])')
out="$app_dir/target/testflight/$build_number"
if ! [[ "$build_number" =~ '^[0-9]{1,4}([.][0-9]{1,2}){0,2}$' ]]; then
  echo "Invalid TestFlight build number" >&2; exit 2
fi
mkdir -p "$out"

echo "Building $bundle_id $version ($build_number), unsigned device archive"
EXACT_VERSION="$version" EXACT_BUILD_NUMBER="$build_number" \
  bun exact.mjs ios --device --archive "$out/unsigned.ipa" --unsigned >"$out/build.log" 2>&1 \
  || { tail -30 "$out/build.log"; echo "build failed: $out/build.log"; exit 1; }

echo "Wrapping in an .xcarchive"
mkdir -p "$out/unpacked"
/usr/bin/ditto -x -k "$out/unsigned.ipa" "$out/unpacked"
app_path=$(/bin/ls -d "$out"/unpacked/Payload/*.app | head -1)
app_name=${app_path:t}
archive="$out/Seed.xcarchive"
mkdir -p "$archive/Products/Applications"
/usr/bin/ditto "$app_path" "$archive/Products/Applications/$app_name"
plist_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app_path/Info.plist")
plist_build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app_path/Info.plist")
plist_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app_path/Info.plist")
if [[ "$plist_version" != "$version" || "$plist_build" != "$build_number" || "$plist_id" != "$bundle_id" ]]; then
  echo "Info.plist mismatch: $plist_id $plist_version ($plist_build), expected $bundle_id $version ($build_number)"; exit 1
fi
# Export compliance, declared in the build so TestFlight never asks per upload. false = the app uses only
# exempt encryption (standard published algorithms: XChaCha20-Poly1305, Ed25519, HKDF). Eric's declaration,
# 2026-11-26. Exact's app.json has no field for it, so it is written before the re-seal below.
archived_plist="$archive/Products/Applications/$app_name/Info.plist"
/usr/libexec/PlistBuddy -c 'Delete :ITSAppUsesNonExemptEncryption' "$archived_plist" 2>/dev/null || true
/usr/libexec/PlistBuddy -c 'Add :ITSAppUsesNonExemptEncryption bool false' "$archived_plist"
# Exact's ad-hoc signature carries an application-identifier without the team prefix, which the export
# rejects against the store profile. Re-seal ad hoc with the entitlements Xcode would have archived.
cat >"$out/archive.entitlements" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>application-identifier</key><string>$team.$bundle_id</string>
  <key>com.apple.developer.team-identifier</key><string>$team</string>
  <key>get-task-allow</key><false/>
  <key>keychain-access-groups</key><array><string>$team.$bundle_id</string></array>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - --entitlements "$out/archive.entitlements" "$archive/Products/Applications/$app_name"

cat >"$archive/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>ApplicationProperties</key><dict>
    <key>ApplicationPath</key><string>Applications/$app_name</string>
    <key>CFBundleIdentifier</key><string>$bundle_id</string>
    <key>CFBundleShortVersionString</key><string>$version</string>
    <key>CFBundleVersion</key><string>$build_number</string>
    <key>Team</key><string>$team</string>
  </dict>
  <key>ArchiveVersion</key><integer>2</integer>
  <key>CreationDate</key><date>$(date -u +%Y-%m-%dT%H:%M:%SZ)</date>
  <key>Name</key><string>Seed</string>
  <key>SchemeName</key><string>Seed</string>
</dict></plist>
PLIST

destination=upload; [[ "${UPLOAD:-1}" == 0 ]] && destination=export
cat >"$out/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>teamID</key><string>$team</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict><key>$bundle_id</key><string>Seed Clipper App Store</string></dict>
  <key>uploadSymbols</key><false/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST

# Unlock only the Seed signing keychain in the login agent's security session.
# Read its password in process so it never appears in process arguments or build logs.
/usr/bin/python3 - <<'PYTHON'
import ctypes as c
from pathlib import Path
root = Path.home() / ".config/secrets/appstoreconnect-mintter-seed"
password = (root / "keychain-password").read_bytes()
security = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
chain = c.c_void_p()
if security.SecKeychainOpen(bytes(root / "distribution.keychain-db"), c.byref(chain)) != 0:
    raise SystemExit("Cannot open the Mintter signing keychain")
if security.SecKeychainUnlock(chain, len(password), password, True) != 0:
    raise SystemExit("Cannot unlock the Mintter signing keychain")
PYTHON
echo "Signing with team $team and ${destination}ing"
# Apple's export shells out to rsync; Homebrew's rsync on PATH breaks it (Probe 2026-10-28).
set +e
PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/xcodebuild -exportArchive -archivePath "$archive" -exportPath "$out/export" \
  -exportOptionsPlist "$out/ExportOptions.plist" -allowProvisioningUpdates "${xcode_auth[@]}" >"$out/export.log" 2>&1
rc=$?
set -e
tail -15 "$out/export.log"
if [[ $rc -ne 0 ]] || ! grep -q -E 'EXPORT SUCCEEDED|Upload succeeded|UPLOAD SUCCEEDED' "$out/export.log"; then
  echo "export/upload failed ($rc): $out/export.log"; exit 1
fi
echo "Done: $bundle_id $version ($build_number) -> $destination."
# Wait for Apple to process the build and tell Eric when testers can install it (no browser needed).
if [[ "$destination" == upload && "${VERIFY:-1}" != 0 ]]; then
  if [[ -f "$key_file" ]]; then
    node tools/testflight-verify.mjs "$build_number" "$version" >"$out/verify.log" 2>&1 && vrc=0 || vrc=$?
    cat "$out/verify.log"
    [[ $vrc -eq 0 ]] || { echo "TestFlight verification failed ($vrc): $out/verify.log"; exit 1; }
  else
    echo "Missing App Store Connect key for internal tester verification" >&2; exit 1
  fi
fi
