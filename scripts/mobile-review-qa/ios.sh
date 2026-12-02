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
touch ReviewUITests/pair.txt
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
for platform in iphone ipad;do
 id=$(awk -v name="$platform" '$1==name{print $2}' "$RUNNER_TEMP/models")
 xcrun simctl boot "$id" || xcrun simctl bootstatus "$id" -b
 xcrun simctl bootstatus "$id" -b
 xcrun simctl status_bar "$id" override --time 9:41 --batteryState charged --batteryLevel 100
 pair="$RUNNER_TEMP/pair-$platform"
 # Build the app and test runner before minting the ten-minute pairing grant.
 xcodebuild build-for-testing -workspace CodeShell.xcworkspace -scheme CodeShell -configuration Release -jobs 4 -destination "platform=iOS Simulator,id=$id" -derivedDataPath "$RUNNER_TEMP/review-sim" > "$RUNNER_TEMP/xcode-build-$platform.log" 2>&1 || { grep -A8 -B2 -E -m 12 '(error:|BUILD FAILED)' "$RUNNER_TEMP/xcode-build-$platform.log" >&2;exit 1; }
 bash "$qa/fixture.sh" "$root" "$pair"
 cp "$pair" ReviewUITests/pair.txt
 xcodebuild test -workspace CodeShell.xcworkspace -scheme CodeShell -configuration Release -jobs 4 -destination "platform=iOS Simulator,id=$id" -derivedDataPath "$RUNNER_TEMP/review-sim" -parallel-testing-enabled NO -only-testing:ReviewUITests/ReviewScreens/testNativePairAndChat > "$RUNNER_TEMP/review-$platform.log" 2>&1 || { grep -E '(error:|failed|Failure|Testing failed)' "$RUNNER_TEMP/review-$platform.log" | sed -E 's/pairing=[A-Za-z0-9_-]+/pairing=[redacted]/g' | tail -14 >&2;exit 1; }
 data=$(xcrun simctl get_app_container "$id" com.cjhyy.codeshell.reviewtests.xctrunner data)
 for name in 01-connect 02-sessions 03-chat;do cp "$data/Documents/$name.png" "$SHOT_DIR/$platform-$name.png";done
 kill "$(cat "$pair.pid")"
 xcrun simctl shutdown "$id"
done
