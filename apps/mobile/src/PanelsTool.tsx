import { iosWebFonts } from "./ios-web-fonts";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from "react-native";
import { WebView } from "react-native-webview";
import { randomUUID } from "expo-crypto";
import type { PanelSnapshot } from "@codeshell/web/panels";
import { readPanelRequest, type NativePanelPrompt } from "@codeshell/web/lib/nativePanelBridge";
import { usePhoneLanguage } from "./phone-language";
import { Row } from "./HostHome";
import { allowPhonePanelNavigation } from "./phone-panel-entry";
import { colors, ui } from "./theme";
import type { WorkbenchApi } from "./workbench-api";

type Destination = { panelId: string } | { manage: true };
interface Props {
  api: WorkbenchApi;
  online: boolean;
  origin: string;
  cwd?: string;
  sessionId?: string;
  header?: React.ReactNode;
  onSubmit?: (request: NativePanelPrompt) => Promise<void>;
}
export function PanelsTool(props: Props) {
  const { api, cwd, online } = props;
  const { language, t } = usePhoneLanguage();
  const [target, open] = useState<Destination>(),
    [snapshot, show] = useState<PanelSnapshot>(),
    [error, fail] = useState(""),
    [revision, refresh] = useState(0),
    [loading, load] = useState(true);
  useEffect(() => {
    if (target || !online) return;
    const abort = new AbortController();
    load(true);
    fail("");
    void api
      .read<PanelSnapshot>("/api/v1/panels", cwd, abort.signal)
      .then((value) => {
        if (!Array.isArray(value?.panels)) throw Error(t("invalidPanelList"));
        if (!abort.signal.aborted) show(value);
      })
      .catch((e) => {
        if (!abort.signal.aborted) fail(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) load(false);
      });
    return () => abort.abort();
  }, [api, cwd, revision, target, online]);
  if (target) return <PanelView {...props} target={target} back={() => open(undefined)} />;
  if (!online)
    return (
      <Text accessibilityRole="alert" style={[ui.muted, { padding: 16 }]}>
        {t("panelWaiting")}
      </Text>
    );
  return (
    <ScrollView
      refreshControl={
        <RefreshControl
          refreshing={loading && !!snapshot}
          onRefresh={() => refresh((n) => n + 1)}
          tintColor={colors.muted}
        />
      }
      contentContainerStyle={{ padding: 16, gap: 10 }}
    >
      {props.header}
      {error ? (
        <Row
          icon="refresh-cw"
          title={error}
          detail={t("reloadPanels")}
          onPress={() => refresh((n) => n + 1)}
        />
      ) : !snapshot ? (
        <ActivityIndicator />
      ) : (
        <>
          {snapshot.panels.length === 0 && <Text style={ui.muted}>{t("noPanels")}</Text>}
          {snapshot.panels.map((panel) => {
            const available = panel.enabled && panel.compatibility.supported;
            return (
              <Row
                key={panel.id}
                icon="layers"
                title={panel.title[language === "en" ? "en" : "zh-CN"] || panel.title.default}
                detail={
                  available
                    ? panel.description || t("openPanel")
                    : panel.globalDisabled
                      ? t("panelDisabled")
                      : !panel.compatibility.supported
                        ? panel.compatibility.reasons.join(" · ") || t("panelUnsupported")
                        : t("panelUnbound")
                }
                disabled={!available}
                onPress={() => open({ panelId: panel.id })}
              />
            );
          })}
          <Row
            icon="sliders"
            title={t("managePanels")}
            detail={t("managePanelDetail")}
            onPress={() => open({ manage: true })}
          />
        </>
      )}
    </ScrollView>
  );
}
function PanelView({
  origin,
  cwd,
  sessionId,
  onSubmit,
  target,
  back,
}: Props & { target: Destination; back: () => void }) {
  const { t } = usePhoneLanguage();
  const [nonce] = useState(() => randomUUID()),
    [error, fail] = useState(""),
    [revision, reload] = useState(0);
  const web = useRef<WebView<object>>(null),
    latest = useRef(0),
    pending = useRef(false);
  const panelId = "panelId" in target ? target.panelId : undefined;
  const entry = new URL("/mobile/", origin);
  entry.searchParams.set("nativePanels", "1");
  if (cwd) entry.searchParams.set("cwd", cwd);
  if (panelId) entry.searchParams.set("panel", panelId);
  if (panelId && sessionId) entry.searchParams.set("session", sessionId);
  entry.hash = nonce;
  const uri = entry.href;
  return (
    <View style={{ flex: 1 }}>
      <Pressable
        accessibilityRole="button"
        style={{ alignSelf: "flex-start", padding: 12 }}
        onPress={back}
      >
        <Text style={ui.text}>{t("panelList")}</Text>
      </Pressable>
      {error ? (
        <Row
          title={error}
          detail={t("reload")}
          onPress={() => {
            fail("");
            latest.current = 0;
            reload((n) => n + 1);
          }}
        />
      ) : (
        <WebView<object>
          ref={web}
          key={revision}
          source={{ uri }}
          injectedJavaScriptBeforeContentLoaded={Platform.OS === "ios" ? iosWebFonts : undefined}
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
          sharedCookiesEnabled
          allowFileAccess={false}
          originWhitelist={["*"]}
          startInLoadingState
          renderLoading={() => <ActivityIndicator style={{ alignSelf: "center" }} />}
          onShouldStartLoadWithRequest={(r) => allowPhonePanelNavigation(r.url, uri, r.isTopFrame)}
          onError={() => fail(t("panelsUnavailable"))}
          onMessage={async ({ nativeEvent }) => {
            if (nativeEvent.url.split("#")[0] !== uri.split("#")[0]) return;
            if (nativeEvent.data === "panel.close:" + nonce && panelId) {
              back();
              return;
            }
            const request = readPanelRequest(nativeEvent.data, nonce, panelId, sessionId);
            if (!onSubmit || !request || request.id <= latest.current) return;
            latest.current = request.id;
            const view = web.current;
            const reply = (error?: string) => {
              if (web.current === view)
                view?.injectJavaScript(
                  "window.dispatchEvent(new CustomEvent('codeshell-panel-result',{detail:" +
                    JSON.stringify({ id: request.id, nonce, error }) +
                    "}));true;",
                );
            };
            if (pending.current) {
              reply(t("panelTaskBusy"));
              return;
            }
            pending.current = true;
            try {
              await onSubmit(request);
              reply();
            } catch (e) {
              reply(e instanceof Error ? e.message : t("sendFailed"));
            } finally {
              pending.current = false;
            }
          }}
        />
      )}
    </View>
  );
}
