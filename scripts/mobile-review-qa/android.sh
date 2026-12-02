#!/usr/bin/env bash
set -Eeuo pipefail
root="$PWD"; qa="$GITHUB_WORKSPACE/helper/scripts/mobile-review-qa"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
for toolbin in "$ANDROID_HOME/cmdline-tools/latest/bin" "$ANDROID_HOME"/cmdline-tools/*/bin; do
 if [[ -x "$toolbin/sdkmanager" && -x "$toolbin/avdmanager" ]];then export PATH="$toolbin:$PATH";break;fi
done
command -v sdkmanager
command -v avdmanager
df -h "$RUNNER_TEMP"
sdkmanager --install 'system-images;android-35;google_apis;x86_64' emulator > "$RUNNER_TEMP/sdk-image.log" 2>&1 || { tail -20 "$RUNNER_TEMP/sdk-image.log";exit 1; }
export ANDROID_USER_HOME="$RUNNER_TEMP/review-android-user"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
avd="$ANDROID_AVD_HOME/codeshell-review.avd"
echo no | avdmanager create avd --force -n codeshell-review -p "$avd" -k 'system-images;android-35;google_apis;x86_64' -d pixel_6
test -s "$avd/config.ini"
if [[ ! -s "$ANDROID_AVD_HOME/codeshell-review.ini" ]];then
 printf 'avd.ini.encoding=UTF-8\npath=%s\ntarget=android-35\n' "$avd" > "$ANDROID_AVD_HOME/codeshell-review.ini"
fi
"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fx codeshell-review
sudo chmod a+rw /dev/kvm
"$ANDROID_HOME/emulator/emulator" -avd codeshell-review -no-window -no-audio -no-snapshot -gpu swiftshader_indirect -no-boot-anim -memory 2048 > "$RUNNER_TEMP/avd.log" 2>&1 &
timeout 120 adb wait-for-device || { tail -25 "$RUNNER_TEMP/avd.log"; exit 1; }
for i in {1..90};do [[ $(adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]] && break;sleep 2;done
test "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1
cd apps/mobile/android
./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon --max-workers=2 > "$RUNNER_TEMP/gradle-screens.log" 2>&1 || { tail -24 "$RUNNER_TEMP/gradle-screens.log";exit 1; }
cd "$root"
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
