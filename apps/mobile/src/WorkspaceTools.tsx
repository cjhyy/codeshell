import { usePhoneLanguage } from "./phone-language";
import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text } from "react-native";
import { ui } from "./theme";
import { Row } from "./HostHome";
import type { WorkbenchApi } from "./workbench-api";

type CatalogEntry = {
  name: string;
  displayName?: string;
  description?: string;
  sourceLabel?: string;
  enabled?: boolean;
};
export function Catalog({
  api,
  kind,
  cwd,
  onManage,
}: {
  api: WorkbenchApi;
  kind: "skills" | "plugins";
  cwd?: string;
  onManage: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [rows, setRows] = useState<CatalogEntry[]>(),
    [error, setError] = useState(""),
    [attempt, retry] = useState(0),
    [selected, select] = useState<string>(),
    [body, setBody] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setRows(undefined);
    setError("");
    setBody("");
    const path = kind === "skills" ? "/api/v1/skills" : "/api/v1/mobile-workbench/plugins";
    void (async () => {
      if (selected && kind === "skills") {
        const data = await api.read<{ content: string }>(
          path + "/detail?name=" + encodeURIComponent(selected),
          cwd,
          abort.signal,
        );
        if (!abort.signal.aborted) setBody(data.content);
      }
      const data = await api.read<Record<string, CatalogEntry[]>>(path, cwd, abort.signal);
      if (!abort.signal.aborted) setRows(data[kind]);
    })().catch((e) => {
      if (!abort.signal.aborted) setError(e.message);
    });
    return () => abort.abort();
  }, [api, kind, cwd, attempt, selected]);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
      <Row title={kind === "plugins" ? t("managePlugins") : t("manageSkills")} onPress={onManage} />
      {selected && <Row title={t("backToList")} onPress={() => select(undefined)} />}
      {error ? (
        <Row title={error} detail={t("tapToRetry")} onPress={() => retry((n) => n + 1)} />
      ) : !rows ? (
        <ActivityIndicator />
      ) : selected ? (
        <>
          <Text style={ui.title}>{selected}</Text>
          <Text selectable style={ui.text}>
            {kind === "skills" ? body : rows.find((x) => x.name === selected)?.sourceLabel}
          </Text>
        </>
      ) : rows.length ? (
        rows.map((r, i) => (
          <Row
            key={r.name + i}
            title={r.displayName || r.name}
            detail={r.description || r.sourceLabel}
            onPress={() => select(r.name)}
          />
        ))
      ) : (
        <Text style={ui.muted}>{kind === "skills" ? t("emptySkills") : t("emptyPlugins")}</Text>
      )}
    </ScrollView>
  );
}
