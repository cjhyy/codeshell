#!/usr/bin/env bash
set -Eeuo pipefail
root="$PWD";qa="$GITHUB_WORKSPACE/helper/scripts/mobile-review-qa"
cd apps/mobile/ios
# Expo 58's build-time Swift annotation scan has a fixed five-second deadline.
# Give the hosted Mac time to finish the same scan before autolinking modules.
python3 - <<'SCAN'
import re
from pathlib import Path
p = Path("../node_modules/expo-modules-autolinking/build/platforms/apple/moduleScanner.js")
source = p.read_text()
updated, n = re.subn(r"(scanner\.scanModules\(roots,\s*\{\s*timeout:\s*)5000", r"\g<1>120000", source)
if n != 1:
    raise SystemExit("Unexpected Expo 58 scanner implementation; verify the locked package.")
p.write_text(updated)
SCAN
pod install > "$RUNNER_TEMP/screen-pods.log" 2>&1
mkdir -p ReviewUITests
cp "$qa/review.swift" ReviewUITests/
if ! ruby -e 'require "xcodeproj"' >/dev/null 2>&1; then
  gem install --no-document --install-dir "$RUNNER_TEMP/review-gems" xcodeproj -v 1.27.0
  export GEM_PATH="$RUNNER_TEMP/review-gems:$(gem env gempath)"
fi
ruby "$qa/ios.rb"
python3 - <<'PY' > "$RUNNER_TEMP/models"
import subprocess,json
d=json.loads(subprocess.check_output(['xcrun','simctl','list','devices','available','--json']))['devices']
for family,match in [('iphone',lambda n:'iPhone' in n and 'Pro Max' in n),('ipad',lambda n:'iPad Pro' in n and '13-inch' in n)]:
 devices=[(r,v) for r,vs in d.items() if 'SimRuntime.iOS-' in r for v in vs if v.get('isAvailable',False) and match(v['name'])]
 if not devices: raise SystemExit('Missing simulator for '+family)
 r,v=sorted(devices,key=lambda x:(tuple(map(int,x[0].split('.iOS-')[1].split('-'))),x[1]['name']))[-1]
 print(family+' '+v['udid'])
PY
xcodebuild -target ReviewUITests -configuration Release -sdk iphonesimulator -showBuildSettings | grep -E ' (PRODUCT_NAME|FULL_PRODUCT_NAME|PRODUCT_MODULE_NAME|TEST_TARGET_NAME|WRAPPER_EXTENSION) ='
# Build the simulator app and XCTest runner once, before either one-use grant exists.
products="$RUNNER_TEMP/review-sim/Build/Products"
iphone=$(awk '$1=="iphone"{print $2}' "$RUNNER_TEMP/models")
xcodebuild build-for-testing -workspace CodeShell.xcworkspace -scheme CodeShell -configuration Release -jobs 4 -destination "platform=iOS Simulator,id=$iphone" -derivedDataPath "$RUNNER_TEMP/review-sim" > "$RUNNER_TEMP/review-build.log" 2>&1 || { grep -A4 -B2 -E -m 12 '(error:|BUILD FAILED)' "$RUNNER_TEMP/review-build.log" >&2; exit 1; }
plans=("$products"/*.xctestrun)
[[ ${#plans[@]} == 1 && -f "${plans[0]}" ]]
for platform in iphone ipad;do
 id=$(awk -v name="$platform" '$1==name{print $2}' "$RUNNER_TEMP/models")
 xcrun simctl boot "$id" || xcrun simctl bootstatus "$id" -b
 xcrun simctl bootstatus "$id" -b
 xcrun simctl status_bar "$id" override --time 9:41 --batteryState charged --batteryLevel 100
 pair="$RUNNER_TEMP/pair-$platform"
 bash "$qa/fixture.sh" "$root" "$pair"
 trap 'kill "$(cat "$pair.pid")" 2>/dev/null || true' EXIT
 # __TESTROOT__ in the Xcode plan is relative to its directory. Keep the
 # private copy beside the original, with credentials only in the test runner.
 plan="$products/review-$platform.xctestrun"
 python3 "$qa/ios-test-plan.py" "${plans[0]}" "$pair" "$plan"
 xcodebuild test-without-building -xctestrun "$plan" -destination "platform=iOS Simulator,id=$id" -parallel-testing-enabled NO -only-testing:ReviewUITests/ReviewScreens/testNativePairAndChat > "$RUNNER_TEMP/review-$platform.log" 2>&1 || { grep -E '(error:|failed|Failure|Testing failed)' "$RUNNER_TEMP/review-$platform.log" | sed -E 's/pairing=[A-Za-z0-9_-]+/pairing=[redacted]/g' | tail -14 >&2;exit 1; }
 data=$(xcrun simctl get_app_container "$id" com.cjhyy.codeshell.reviewtests.xctrunner data)
 for name in 01-connect 02-sessions 03-chat;do cp "$data/Documents/$name.png" "$SHOT_DIR/$platform-$name.png";done
 kill "$(cat "$pair.pid")"
 trap - EXIT
 xcrun simctl shutdown "$id"
done
