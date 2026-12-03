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
gradle_log="$RUNNER_TEMP/gradle-screens.log"
refresh=()
for attempt in 1 2 3; do
 if ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon --max-workers=2 "${refresh[@]}" > "$gradle_log" 2>&1; then break; fi
 if [[ "$attempt" == 3 ]] || ! grep -Ei 'could not (find|resolve|GET|HEAD|download)|timed out|connection reset|HTTP 5[0-9][0-9]' "$gradle_log" > /dev/null; then
   tail -32 "$gradle_log"; exit 1
 fi
 echo "Retrying Gradle dependency resolution (attempt $((attempt+1)) of 3)."
 refresh=(--refresh-dependencies)
 sleep "$((attempt*10))"
done
cd "$root"
adb shell wm size 1080x2400
adb shell wm density 420
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 0
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb reverse tcp:7788 tcp:7788
apk_dir=apps/mobile/android/app/build/outputs/apk/release
mapfile -t apks < <(find "$apk_dir" -maxdepth 1 -type f -name '*.apk')
[[ ${#apks[@]} == 1 ]]
apk="${apks[0]}"
build_tools=$(find "$ANDROID_HOME/build-tools" -name apksigner -type f | sort -V | tail -1)
test -x "$build_tools"
if ! "$build_tools" verify "$apk" >/dev/null 2>&1; then
 # The emulator requires an installable APK. The generated debug keystore only
 # signs this runner-local copy; the review artifact contains PNG files.
 emulator_apk="$RUNNER_TEMP/emulator-only.apk"
 "$build_tools" sign --ks apps/mobile/android/app/debug.keystore --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android --out "$emulator_apk" "$apk"
 "$build_tools" verify "$emulator_apk"
 apk="$emulator_apk"
fi
adb install "$apk"
export PAIR_FILE="$RUNNER_TEMP/android-pair"
bash "$qa/fixture.sh" "$root" "$PAIR_FILE"
adb shell am start -n com.cjhyy.codeshell.mobile/.MainActivity
python3 "$qa/android.py"
