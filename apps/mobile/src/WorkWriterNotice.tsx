import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { usePhoneLanguage } from "./phone-language";
import { ui } from "./theme";

export function WorkWriterNotice({
  writer,
  disabled,
  onFork,
}: {
  writer: NonNullable<RemoteApp["workSessionRead"]["writer"]>;
  disabled: boolean;
  onFork: (id: string) => void;
}) {
  const { t } = usePhoneLanguage();
  const [pending, setPending] = useState<"retry" | "fork">();
  const [notice, setNotice] = useState<"failed" | "occupied">();
  const active = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function resolve(action: "retry" | "fork") {
    if (disabled || active.current) return;
    active.current = true;
    setPending(action);
    setNotice(undefined);
    try {
      const result = await writer.resolve(action);
      if (!mounted.current) return;
      if (result.kind === "forked") onFork(result.sessionId);
      else if (result.kind !== "available") setNotice(result.kind);
    } catch {
      setNotice("failed");
    } finally {
      active.current = false;
      setPending(undefined);
    }
  }
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 10, gap: 6 }}>
      <Text style={[ui.text, { fontWeight: "600" }]}>{t("workWriterTitle")}</Text>
      <Text style={ui.muted} accessibilityLiveRegion="polite">
        {t(
          notice === "failed"
            ? "workWriterFailed"
            : notice === "occupied"
              ? "writerOccupied"
              : "workWriterHelp",
        )}
      </Text>
      <View
        style={[ui.row, { flexWrap: "wrap", gap: 10, opacity: disabled || pending ? 0.55 : 1 }]}
      >
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          disabled={disabled || !!pending}
          onPress={() => void resolve("retry")}
        >
          <Text style={ui.ghostText}>{t(pending === "retry" ? "checkingWriter" : "retry")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={ui.button}
          disabled={disabled || !!pending}
          onPress={() => void resolve("fork")}
        >
          <Text style={ui.buttonText}>
            {t(pending === "fork" ? "workWriterForking" : "workWriterFork")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
