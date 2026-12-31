import { usePhoneLanguage } from "./phone-language";
import { HostAccessLost } from "./display-state";
import { ReadStatus } from "./ReadStatus";
import { useDisplayPreference } from "./use-display-preference";
import { SettingsLoading } from "./SettingsLoading";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import type { ProviderQuota } from "../../../packages/coding/src/quota/types";
import type { UsageProviderDescriptor } from "../../../packages/desktop/src/shared/usage-providers";
import type {
  RecordedUsageMetrics,
  UsageRange,
} from "../../../packages/desktop/src/shared/usageOverview";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

const ranges = [
  ["24h", "range24Hours"],
  ["7d", "range7Days"],
  ["30d", "range30Days"],
  ["all", "all"],
] as const;
const metrics = [
  ["totalTokens", "totalTokens"],
  ["promptTokens", "input"],
  ["completionTokens", "output"],
  ["cacheReadTokens", "cacheReads"],
  ["apiRequests", "apiRequests"],
  ["cliTurns", "cliTurns"],
] as const;

function useHostRead<T>(api: WorkbenchApi, path: string, revision: number) {
  const { t } = usePhoneLanguage();
  const { display } = api;
  const request = useMemo(() => ({}), [display, path, revision]);
  type Snapshot = {
    path: string;
    display: typeof display;
    request: object;
    value?: T;
    error?: string;
  };
  const [state, setState] = useState<Snapshot>();
  const same =
    state?.display === display &&
    state.path === path &&
    (display.owner || state.request === request)
      ? state
      : undefined;
  const value = same ? same.value : display.get<T>(path);
  useEffect(() => {
    let active = true;
    // Keep a snapshot for this exact resource while the new revision is in flight.
    const saved = display.get<T>(path);
    void display
      .read(path, () => api.read<T>(path))
      .then(
        (next) => {
          if (!active) return;
          display.remember(path, next);
          setState({ display, path, request, value: next });
        },
        (cause) => {
          if (!active) return;
          const denied = cause instanceof HostAccessLost;
          if (denied) display.forget(path);
          setState((old) => ({
            display,
            path,
            request,
            value: denied
              ? undefined
              : display.owner && old?.display === display && old.path === path
                ? old.value
                : saved,
            error: cause instanceof Error ? cause.message : t("couldNotLoadTryAgain"),
          }));
        },
      );
    return () => {
      active = false;
    };
  }, [api, display, path, request]);
  return { value, loading: same?.request !== request, error: same?.error };
}

function ProviderCard({
  provider,
  api,
  disabled,
}: {
  provider: UsageProviderDescriptor;
  api: WorkbenchApi;
  disabled: boolean;
}) {
  const { t } = usePhoneLanguage();
  const [result, setResult] = useState<ProviderQuota>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function query() {
    if (disabled || inFlight.current || !provider.quota.supported) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const quota = await api.queryQuota<ProviderQuota>(provider.id);
      if (mounted.current) {
        setResult(quota);
        if (quota.errorCode)
          setError(
            quota.errorCode === "auth-required"
              ? t("providerSignIn", { provider: provider.displayName })
              : quota.errorCode === "unavailable"
                ? t("providerNotFound")
                : t("quotaUnavailable"),
          );
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : t("queryFailedTryAgain"));
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={ui.title}>{provider.displayName}</Text>
          <Text style={ui.muted}>
            {provider.source === "cli"
              ? t("localCli")
              : t("modelConnection") + " " + (provider.connectionCount ?? 1)}
          </Text>
        </View>
        {provider.quota.supported && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={provider.displayName + " " + t("checkQuota")}
            disabled={disabled || busy}
            onPress={() => void query()}
            style={ui.ghostButton}
          >
            <Text style={ui.ghostText}>
              {busy ? t("checking") : result || error ? t("refreshQuota") : t("checkQuota")}
            </Text>
          </Pressable>
        )}
      </View>
      <Text style={ui.muted}>
        {!provider.quota.supported
          ? t("quotaUnsupported")
          : provider.quota.queryCost === "minimal-usage"
            ? t("quotaCheckCost")
            : t("quotaCheckFree")}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : (
        result && (
          <>
            {result.planType && (
              <Text style={ui.muted}>
                {t("plan")} {result.planType}
              </Text>
            )}
            {!result.windows?.length && <Text style={ui.muted}>{t("noQuotaWindows")}</Text>}
            {result.windows?.map((w) => {
              const pct = Number.isFinite(w.usedPercent)
                ? Math.max(0, Math.min(100, w.usedPercent))
                : null;
              const label =
                w.kind === "5h"
                  ? t("range5Hours")
                  : w.kind === "7d"
                    ? t("range7Days")
                    : w.kind === "overage"
                      ? t("extraUsage")
                      : w.kind.replace(/^7d[_-]/, t("quotaWeekPrefix") + " ");
              return (
                <View key={w.kind} style={{ gap: 5 }}>
                  <View style={styles.row}>
                    <Text style={[ui.text, { flex: 1 }]}>{label}</Text>
                    <Text style={ui.text}>
                      {pct === null ? "—" : t("used") + " " + Math.round(pct) + "%"}
                    </Text>
                  </View>
                  {pct !== null && (
                    <View style={styles.track}>
                      <View
                        style={{
                          width: `${pct}%`,
                          height: 4,
                          backgroundColor: pct >= 90 ? colors.warn : colors.ok,
                        }}
                      />
                    </View>
                  )}
                  {!!w.resetsAt && (
                    <Text style={ui.muted}>
                      {new Date(w.resetsAt * 1000).toLocaleString()} {t("resets")}
                    </Text>
                  )}
                </View>
              );
            })}
          </>
        )
      )}
    </View>
  );
}

function UsageContent({
  api,
  deviceName,
  range,
  setRange,
  onBack,
}: {
  api: WorkbenchApi;
  deviceName: string;
  range: UsageRange;
  setRange: (value: UsageRange) => void;
  onBack?: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [revision, setRevision] = useState(0);
  const providers = useHostRead<UsageProviderDescriptor[]>(
    api,
    "/api/v1/usage/providers",
    revision,
  );
  const history = useHostRead<RecordedUsageMetrics>(
    api,
    "/api/v1/usage/history?range=" + range,
    revision,
  );
  const loading = providers.loading || history.loading;
  const error = providers.error || history.error;
  const [pulling, setPulling] = useState(false);
  useEffect(() => {
    if (!loading) setPulling(false);
  }, [loading]);
  const refresh = () => {
    if (!loading) setRevision((n) => n + 1);
  };
  return (
    <>
      <View style={styles.header}>
        <UsageHeading onBack={onBack} compact={!!error} />
        {error ? (
          <ReadStatus text={error} retry={refresh} label={t("retryUsage")} busy={loading} />
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("refreshUsage")}
            accessibilityState={{ disabled: loading, busy: loading }}
            disabled={loading}
            style={styles.refresh}
            onPress={refresh}
          >
            <Feather name="refresh-cw" size={18} color={loading ? colors.muted : colors.text} />
          </Pressable>
        )}
      </View>
      {!providers.value && !history.value && !error ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 18 }}>
          <SettingsLoading label={t("loadingUsage")} />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={pulling && loading}
              tintColor={colors.muted}
              onRefresh={() => {
                if (!loading) {
                  setPulling(true);
                  refresh();
                }
              }}
            />
          }
        >
          {onBack && (
            <>
              <Text accessibilityRole="header" style={[ui.title, { fontSize: 24 }]}>
                {t("usage")}
              </Text>
              <Text style={ui.muted}>{deviceName}</Text>
            </>
          )}
          {(providers.value || providers.loading) && (
            <Text accessibilityRole="header" style={ui.title}>
              {t("localProvidersAndQuotas")}
            </Text>
          )}
          {!providers.value ? (
            providers.loading ? (
              <Text style={ui.muted}>{t("loadingProviders")}</Text>
            ) : null
          ) : providers.value.length === 0 ? (
            <Text style={ui.muted}>{t("noLocalProviders")}</Text>
          ) : (
            providers.value.map((provider) => (
              <ProviderCard
                disabled={providers.loading || !!providers.error}
                key={provider.id}
                provider={provider}
                api={api}
              />
            ))
          )}
          <Text accessibilityRole="header" style={[ui.title, { marginTop: 12 }]}>
            {t("usageHistory")}
          </Text>
          <View style={styles.ranges}>
            {ranges.map(([id, label]) => (
              <Pressable
                key={id}
                accessibilityRole="button"
                aria-selected={id === range}
                accessibilityState={{ selected: id === range }}
                style={[styles.range, range === id && { backgroundColor: colors.panelAlt }]}
                onPress={() => setRange(id)}
              >
                <Text style={range === id ? ui.ghostText : ui.muted}>{t(label)}</Text>
              </Pressable>
            ))}
          </View>
          {!history.value ? (
            <ReadStatus
              busy={history.loading}
              text={history.loading ? t("loadingUsageHistory") : t("usageHistoryUnavailable")}
            />
          ) : (
            <View style={styles.card}>
              {metrics.map(([id, label]) => (
                <View style={styles.row} key={id}>
                  <Text style={[ui.muted, { flex: 1 }]}>{t(label)}</Text>
                  <Text style={ui.text}>{history.value![id]?.toLocaleString() ?? "—"}</Text>
                </View>
              ))}
              {(history.value.partial || history.value.unknownUsageRequests > 0) && (
                <Text style={ui.muted}>
                  {history.value.partial ? t("showingPartialHistory") : t("missingTokenCounts")}
                </Text>
              )}
            </View>
          )}
        </ScrollView>
      )}
    </>
  );
}

export function HostUsage({
  api,
  deviceName,
  online,
  onBack,
}: {
  api: WorkbenchApi;
  deviceName: string;
  online: boolean;
  onBack?: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [range, setRange] = useDisplayPreference("usageRange");
  if (online && range)
    return (
      <View style={{ flex: 1 }}>
        <UsageContent
          api={api}
          deviceName={deviceName}
          range={range}
          setRange={setRange}
          onBack={onBack}
        />
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.header}>
        <UsageHeading onBack={onBack} />
      </View>
      {online ? (
        <SettingsLoading label={t("loadingUsage")} />
      ) : (
        <ReadStatus text={t("usageOffline")} />
      )}
    </View>
  );
}
function UsageHeading({ onBack, compact }: { onBack?: () => void; compact?: boolean }) {
  const { t } = usePhoneLanguage();
  if (!onBack)
    return (
      <Text accessibilityRole="header" style={ui.title}>
        {t("usage")}
      </Text>
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("backSettings")}
      onPress={onBack}
      style={[styles.row, { minHeight: 44, minWidth: 44, gap: 4, alignSelf: "flex-start" }]}
    >
      <Feather name="chevron-left" size={18} color={colors.text} />
      {!compact && <Text style={ui.text}>{t("backSettings")}</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { ...ui.row, justifyContent: "space-between", paddingHorizontal: 16, paddingTop: 12 },
  refresh: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  card: { padding: 16, borderRadius: 14, backgroundColor: colors.panel, gap: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  ranges: {
    flexDirection: "row",
    gap: 2,
    borderRadius: 12,
    backgroundColor: colors.panel,
    padding: 3,
  },
  range: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 10,
  },
  error: { color: colors.err, fontSize: 14 },
  track: { height: 4, backgroundColor: colors.border, borderRadius: 2, overflow: "hidden" },
});
