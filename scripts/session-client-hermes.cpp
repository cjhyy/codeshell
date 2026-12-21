// Minimal macOS JSI host for the Metro iOS replay. No device APIs or timers.
#include <hermes/hermes.h>
#include <fstream>
#include <iostream>
#include <iterator>
int main(int argc, char **argv) {
  if (argc != 2) return 2;
  try {
    std::ifstream file(argv[1], std::ios::binary);
    if (!file) return 2;
    std::string bundle(std::istreambuf_iterator<char>(file), {});
    auto runtime = facebook::hermes::makeHermesRuntime(
        hermes::vm::RuntimeConfig::Builder().withMicrotaskQueue(true).build());
    runtime->evaluateJavaScript(std::make_shared<facebook::jsi::StringBuffer>(std::move(bundle)), "replay.hbc");
    while (!runtime->drainMicrotasks()) {}
    auto result = runtime->global().getProperty(*runtime, "replayResult");
    if (!result.isString()) return 3;
    std::cout << result.asString(*runtime).utf8(*runtime);
  } catch (const std::exception &err) {
    std::cerr << err.what() << std::endl;
    return 1;
  }
}
