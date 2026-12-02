#!/usr/bin/env bash
set -Eeuo pipefail
root="$PWD"; qa="$GITHUB_WORKSPACE/helper/scripts/mobile-review-qa"
cd apps/mobile/android
./gradlew :app:assembleRelease --no-daemon --max-workers=2 > "$RUNNER_TEMP/gradle-screens.log" 2>&1 || { tail -24 "$RUNNER_TEMP/gradle-screens.log";exit 1; }
cd "$root"
sdkmanager --install 'system-images;android-35;google_apis;x86_64' emulator > "$RUNNER_TEMP/sdk-image.log"
echo no | avdmanager create avd --force -n codeshell-review -k 'system-images;android-35;google_apis;x86_64' -d pixel_6
sudo chmod a+rw /dev/kvm
"$ANDROID_HOME/emulator/emulator" -avd codeshell-review -no-window -no-audio -no-snapshot -gpu swiftshader_indirect -no-boot-anim -memory 2048 > "$RUNNER_TEMP/avd.log" 2>&1 &
adb wait-for-device
for i in {1..90};do [[ $(adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]] && break;sleep 2;done
test "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1
adb shell wm size 1080x2400
adb shell wm density 420
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb reverse tcp:7788 tcp:7788
adb install apps/mobile/android/app/build/outputs/apk/release/app-release.apk
export PAIR_FILE="$RUNNER_TEMP/android-pair"
bash "$qa/fixture.sh" "$root" "$PAIR_FILE"
adb shell am start -n com.cjhyy.codeshell.mobile/.MainActivity
python3 "$qa/android.py"
