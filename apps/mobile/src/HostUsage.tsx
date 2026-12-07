import Feather from "@expo/vector-icons/Feather";
import { useEffect, useRef, useState } from "react";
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
  ["24h", "24 小时"],
  ["7d", "7 天"],
  ["30d", "30 天"],
  ["all", "全部"],
] as const;
const metrics = [
  ["totalTokens", "总 Token"],
  ["promptTokens", "输入"],
  ["completionTokens", "输出"],
  ["cacheReadTokens", "缓存读取"],
  ["apiRequests", "API 请求"],
  ["cliTurns", "CLI 轮次"],
] as const;

function useHostRead<T>(api: WorkbenchApi, path: string, revision: number) {
  const [state, setState] = useState<{ value?: T; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    void api.read<T>(path, undefined, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ value });
      },
      (error) => {
        if (!controller.signal.aborted)
          setState({ error: error.message || "读取失败，请下拉刷新。" });
      },
    );
    return () => controller.abort();
  }, [api, path, revision]);
  return state;
}

function ProviderCard({ provider, api }: { provider: UsageProviderDescriptor; api: WorkbenchApi }) {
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
    if (inFlight.current || !provider.quota.supported) return;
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
              ? "请先在电脑上登录 " + provider.displayName + "。"
              : quota.errorCode === "unavailable"
                ? "电脑上未找到该服务商。"
                : "暂时无法取得额度，请稍后重试。",
          );
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "查询失败，请重试。");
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
              ? "本机 CLI"
              : "模型连接 · " + (provider.connectionCount ?? 1)}
          </Text>
        </View>
        {provider.quota.supported && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={provider.displayName + " 查询额度"}
            disabled={busy}
            onPress={() => void query()}
            style={ui.ghostButton}
          >
            <Text style={ui.ghostText}>
              {busy ? "查询中…" : result || error ? "重新查询" : "查询额度"}
            </Text>
          </Pressable>
        )}
      </View>
      <Text style={ui.muted}>
        {!provider.quota.supported
          ? "此连接未提供订阅额度。"
          : provider.quota.queryCost === "minimal-usage"
            ? "查询会使用极少量 Claude 额度。"
            : "查询不会消耗模型额度。"}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : (
        result && (
          <>
            {result.planType && <Text style={ui.muted}>套餐 · {result.planType}</Text>}
            {!result.windows?.length && <Text style={ui.muted}>服务商尚未返回额度窗口。</Text>}
            {result.windows?.map((w) => {
              const pct = Number.isFinite(w.usedPercent)
                ? Math.max(0, Math.min(100, w.usedPercent))
                : null;
              const label =
                w.kind === "5h"
                  ? "5 小时"
                  : w.kind === "7d"
                    ? "7 天"
                    : w.kind === "overage"
                      ? "超额用量"
                      : w.kind.replace(/^7d[_-]/, "7 天 · ");
              return (
                <View key={w.kind} style={{ gap: 5 }}>
                  <View style={styles.row}>
                    <Text style={[ui.text, { flex: 1 }]}>{label}</Text>
                    <Text style={ui.text}>
                      {pct === null ? "—" : "已用 " + Math.round(pct) + "%"}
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
                      {new Date(w.resetsAt * 1000).toLocaleString()} 重置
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

function UsageContent({ api }: { api: WorkbenchApi }) {
  const [range, setRange] = useState<UsageRange>("30d");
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
  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={
            revision > 0 && !providers.value && !providers.error && !history.value && !history.error
          }
          tintColor={colors.muted}
          onRefresh={() => setRevision((n) => n + 1)}
        />
      }
    >
      <Text accessibilityRole="header" style={ui.title}>
        本机服务商与额度
      </Text>
      {providers.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {providers.error}
        </Text>
      ) : !providers.value ? (
        <Text style={ui.muted}>正在读取电脑上的服务商…</Text>
      ) : providers.value.length === 0 ? (
        <Text style={ui.muted}>电脑上尚未发现服务商。</Text>
      ) : (
        providers.value.map((provider) => (
          <ProviderCard key={provider.id} provider={provider} api={api} />
        ))
      )}
      <Text accessibilityRole="header" style={[ui.title, { marginTop: 12 }]}>
        使用记录
      </Text>
      <View style={styles.ranges}>
        {ranges.map(([id, label]) => (
          <Pressable
            key={id}
            accessibilityRole="button"
            accessibilityState={{ selected: id === range }}
            style={[styles.range, range === id && { backgroundColor: colors.panelAlt }]}
            onPress={() => setRange(id)}
          >
            <Text style={range === id ? ui.ghostText : ui.muted}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {history.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {history.error}
        </Text>
      ) : !history.value ? (
        <Text style={ui.muted}>正在读取使用记录…</Text>
      ) : (
        <View style={styles.card}>
          {metrics.map(([id, label]) => (
            <View style={styles.row} key={id}>
              <Text style={[ui.muted, { flex: 1 }]}>{label}</Text>
              <Text style={ui.text}>{history.value![id]?.toLocaleString() ?? "—"}</Text>
            </View>
          ))}
          {(history.value.partial || history.value.unknownUsageRequests > 0) && (
            <Text style={ui.muted}>
              {history.value.partial ? "当前显示已读取的部分记录。" : "部分请求未上报 Token 数。"}
            </Text>
          )}
        </View>
      )}
    </ScrollView>
  );
}

export function HostUsage({
  api,
  deviceName,
  online,
  relay,
  onBack,
}: {
  api: WorkbenchApi;
  deviceName: string;
  online: boolean;
  relay: boolean;
  onBack: () => void;
}) {
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="全部设置"
          onPress={onBack}
          style={styles.row}
        >
          <Feather name="chevron-left" size={18} color={colors.text} />
          <Text style={ui.text}>全部设置</Text>
        </Pressable>
        <Text accessibilityRole="header" style={[ui.title, { fontSize: 24 }]}>
          用量
        </Text>
        <Text style={ui.muted}>{deviceName}</Text>
      </View>
      {online && !relay ? (
        <UsageContent api={api} />
      ) : (
        <Text style={[ui.muted, { marginHorizontal: 16 }]}>
          {relay
            ? "请使用电脑上的局域网配对入口连接后查看本机用量。"
            : "连接电脑后即可查看本机用量。"}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { padding: 16, gap: 12 },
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
    minHeight: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 10,
  },
  error: { color: colors.err, fontSize: 14 },
  track: { height: 4, backgroundColor: colors.border, borderRadius: 2, overflow: "hidden" },
});
