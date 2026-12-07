#!/usr/bin/env bash
# Run from the generated apps/mobile/ios project on the hosted Xcode runner.
set -euo pipefail
umask 077

bundle_id="$(node -p 'require("../app.json").expo.ios.bundleIdentifier')"
base_build="$(node -p 'require("../app.json").expo.ios.buildNumber')"
[[ "$base_build" =~ ^[0-9]+$ && "${TESTFLIGHT_BUILD_SEQUENCE:-}" =~ ^[0-9]+$ ]]
# App Store Connect rejects a repeated build number for one version, and export
# leaves it unmanaged, so append the growing run number to app.json's base.
build_number="$base_build.$TESTFLIGHT_BUILD_SEQUENCE"
keychain="$RUNNER_TEMP/testflight.keychain-db"
private_dir="$(mktemp -d "$RUNNER_TEMP/testflight-signing.XXXXXX")"
profile_dir="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
profile_path=""
cleanup() {
  [[ -z "$profile_path" ]] || rm -f "$profile_path"
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$private_dir"
}
trap cleanup EXIT

printf '%s' "$IOS_DISTRIBUTION_P12" | base64 -D > "$private_dir/distribution.p12"
printf '%s' "$IOS_APPSTORE_PROFILE" | base64 -D > "$private_dir/app.mobileprovision"
security cms -D -i "$private_dir/app.mobileprovision" > "$private_dir/profile.plist"
profile_name="$(plutil -extract Name raw "$private_dir/profile.plist")"
profile_uuid="$(plutil -extract UUID raw "$private_dir/profile.plist")"
[[ "$(plutil -extract TeamIdentifier.0 raw "$private_dir/profile.plist")" == "$APPLE_TEAM_ID" ]]
[[ "$(plutil -extract Entitlements.application-identifier raw "$private_dir/profile.plist")" == "$APPLE_TEAM_ID.$bundle_id" ]]
[[ "$(plutil -extract Entitlements.beta-reports-active raw "$private_dir/profile.plist")" == true ]]

keychain_pass="$(openssl rand -hex 32)"
security create-keychain -p "$keychain_pass" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$keychain_pass" "$keychain"
security import "$private_dir/distribution.p12" -k "$keychain" -P "$IOS_DISTRIBUTION_P12_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_pass" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" "$HOME/Library/Keychains/login.keychain-db"
unset IOS_DISTRIBUTION_P12 IOS_DISTRIBUTION_P12_PASSWORD IOS_APPSTORE_PROFILE keychain_pass
rm "$private_dir/distribution.p12"
mkdir -p "$profile_dir"
profile_path="$profile_dir/$profile_uuid.mobileprovision"
cp "$private_dir/app.mobileprovision" "$profile_path"

# Set signing only on the app target. CocoaPods resource bundles have no App Store profile.
if ! ruby -e 'require "xcodeproj"' 2>/dev/null; then
  gem install --no-document --install-dir "$RUNNER_TEMP/testflight-gems" xcodeproj -v 1.27.0
  export GEM_PATH="$RUNNER_TEMP/testflight-gems:$(gem env gempath)"
fi
ruby - "$APPLE_TEAM_ID" "$profile_name" > "$private_dir/info-plist-path" <<'RUBY'
require "xcodeproj"
project = Xcodeproj::Project.open("CodeShell.xcodeproj")
target = project.targets.find { |t| t.name == "CodeShell" } or abort "Missing CodeShell target"
release = target.build_configurations.find { |c| c.name == "Release" } or abort "Missing Release configuration"
config = release.build_settings
config["CODE_SIGN_STYLE"] = "Manual"
config["DEVELOPMENT_TEAM"] = ARGV.fetch(0)
config["CODE_SIGN_IDENTITY[sdk=iphoneos*]"] = "Apple Distribution"
config["PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]"] = ARGV.fetch(1)
project.save
puts config.fetch("INFOPLIST_FILE")
RUBY
info_plist="$(cat "$private_dir/info-plist-path")"
[[ -f "$info_plist" ]]
plutil -replace CFBundleVersion -string "$build_number" "$info_plist"

archive="$RUNNER_TEMP/CodeShell.xcarchive"
xcodebuild -workspace CodeShell.xcworkspace -scheme CodeShell -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$archive" archive
app="$archive/Products/Applications/CodeShell.app"
test -s "$app/main.jsbundle"
codesign --verify --deep --strict "$app"
[[ "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" == "$bundle_id" ]]
[[ "$(plutil -extract CFBundleVersion raw "$app/Info.plist")" == "$build_number" ]]
[[ "$(plutil -extract CFBundleShortVersionString raw "$app/Info.plist")" == "$(node -p 'require("../app.json").expo.version')" ]]

options="$private_dir/export.plist"
python3 - "$options" "$APPLE_TEAM_ID" "$bundle_id" "$profile_name" <<'PY'
import plistlib
import sys

path, team, bundle, profile = sys.argv[1:]
with open(path, "wb") as dest:
    plistlib.dump({
        "method": "app-store-connect",
        "destination": "export",
        "teamID": team,
        "signingStyle": "manual",
        "signingCertificate": "Apple Distribution",
        "provisioningProfiles": {bundle: profile},
        "manageAppVersionAndBuildNumber": False,
    }, dest)
PY
xcodebuild -exportArchive -archivePath "$archive" -exportPath "$RUNNER_TEMP/testflight" -exportOptionsPlist "$options"
