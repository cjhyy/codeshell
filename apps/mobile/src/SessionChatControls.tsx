import type { HostConfiguration } from "./host-configuration";
import {
  commandSuggestions,
  sameTarget,
  type CommandCatalog,
  type ComposerTarget,
  configuredEffort,
  modelName,
  permissionChoices,
  type PermissionPanel,
} from "./composer-options";
import { usePhoneLanguage } from "./phone-language";
import Feather from "@expo/vector-icons/Feather";
import { groupModelOptions } from "@codeshell/web/lib/modelGroups";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { sessionModelRow, sessionRowModel } from "@codeshell/web/hooks/sessionModel";
import { cliSessionControlBlock } from "@codeshell/web/lib/cliSessionControls";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft, PhoneModelChoice } from "./message-draft";
import { colors, ui } from "./theme";
import { workModelEcho, workRunning, workWritable } from "./work-session-state";

type Mode = RemoteApp["permissionMode"];

export function CommandSuggestions({
  target,
  catalog,
  draft,
  onChange,
}: {
  target?: ComposerTarget;
  catalog: CommandCatalog;
  draft: MobileMessageDraft;
  onChange: () => void;
}) {
  if (!sameTarget(target, catalog.target)) return null;
  const suggestions = commandSuggestions(draft.text, catalog.commands);
  if (!suggestions.length) return null;
  return (
    <ScrollView style={styles.suggestions} keyboardShouldPersistTaps="always">
      {suggestions.map(({ command, name, description, source, revision }) => (
        <Pressable
          key={command}
          accessibilityRole="button"
          accessibilityLabel={[command, name, description, source].join(" · ")}
          style={styles.suggestion}
          onPress={() => {
            // Selection fills the draft. Only the send button can submit it.
            draft.edit(command + " ");
            draft.command = revision ? { name: command, revision } : undefined;
            onChange();
          }}
        >
          <View style={[ui.row, { gap: 6 }]}>
            <Text style={[ui.text, { flex: 1 }]} numberOfLines={2}>
              {name} · {command}
            </Text>
            <Text style={[ui.muted, { maxWidth: "38%" }]} numberOfLines={2}>
              {source}
            </Text>
          </View>
          <Text style={ui.muted} numberOfLines={2}>
            {description}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

/** Keep short catalogs one tap away. Long groups expand independently,
 * and closing the sheet unmounts them so the next visit starts compact. */
function ModelGroup({
  title,
  count,
  selected,
  children,
}: {
  title: string;
  count: number;
  selected?: string;
  children: (expanded: boolean) => React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  if (!count) return null;
  if (count <= 8)
    return (
      <>
        <Text style={styles.section}>{title}</Text>
        {children(true)}
      </>
    );
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        style={styles.option}
        onPress={() => setOpen((value) => !value)}
      >
        <View style={{ flex: 1 }}>
          <Text style={ui.text}>{title}</Text>
          {selected && (
            <Text numberOfLines={1} style={ui.muted}>
              {t("selected")} {selected}
            </Text>
          )}
        </View>
        <Text style={ui.muted}>{count}</Text>
        <Feather name={open ? "chevron-up" : "chevron-down"} size={18} color={colors.muted} />
      </Pressable>
      {children(open)}
    </>
  );
}

function Option({
  label,
  description,
  selected,
  danger,
  disabled,
  onPress,
}: {
  label: string;
  description?: string;
  selected?: boolean;
  danger?: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      aria-checked={!!selected}
      disabled={disabled}
      style={[styles.option, disabled && styles.disabled]}
      onPress={onPress}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[ui.text, danger && { color: colors.warn }]}>{label}</Text>
        {description && <Text style={ui.muted}>{description}</Text>}
      </View>
      {selected ? <Text style={styles.check}>✓</Text> : null}
    </Pressable>
  );
}

export function SessionChatControls({
  app,
  work,
  sessionId,
  composer,
  onChange,
  onNewNativeSession,
  onDetails,
  approval,
  configuration,
}: {
  app: PhoneApp;
  approval?: PermissionPanel;
  configuration?: HostConfiguration | null;
  work?: NonNullable<RemoteApp["workSessionRead"]>["selection"];
  sessionId: string;
  composer: MobileMessageDraft;
  onChange: () => void;
  onDetails?: () => void;
  onNewNativeSession?: (model?: PhoneModelChoice) => void;
}) {
  const inset = useSafeAreaInsets();
  const { t, language } = usePhoneLanguage();
  const [panel, setPanel] = useState<"model" | "permission" | null>(null);
  const [confirmBypass, setConfirmBypass] = useState<PermissionPanel>();
  const inRoom = app.activeRoomId === sessionId;
  const room = inRoom ? app.activeRoom : undefined;
  const mode = approval?.current;
  const roomBlock = inRoom ? cliSessionControlBlock(app, language) : undefined;
  const roomModelSupported = !inRoom || Boolean(app.ccRoomModelSelection && app.setCcRoomModel);
  const session = app.sessions.find((item) => item.id === sessionId);
  const externalProvider =
    session?.provider === "codex" || session?.provider === "claude-code"
      ? session.provider
      : !session?.provider && /^(codex|claude-code)\//.test(session?.model ?? "")
        ? session!.model!.split("/")[0]
        : undefined;
  const writable = work?.sessionId === sessionId && workWritable(work);
  // The directory row of this Session: its model setting and the value in effect.
  const row = inRoom
    ? undefined
    : sessionModelRow(
        { sessions: app.workSessionRead?.sessions ?? [], selection: work },
        sessionId,
      );
  const echo = workModelEcho(row);
  const turnBlocked =
    !!app.composerChanging ||
    !!app.accountAccessRequired ||
    app.status !== "online" ||
    app.loading.sessionHistory ||
    composer.sending ||
    composer.deliveryUncertain ||
    app.approvals.some((a) => !a.roomId && (!a.sessionId || a.sessionId === sessionId));
  const pending =
    (!inRoom && work?.sessionId === sessionId && workRunning(work)) ||
    app.chat.run === "running" ||
    app.chat.run === "waiting" ||
    !!app.turnQueue?.entries.length ||
    (!inRoom &&
      app.approvals.some((a) => !a.roomId && (!a.sessionId || a.sessionId === sessionId))) ||
    composer.sending ||
    composer.deliveryUncertain;
  const blocked =
    !!app.composerChanging ||
    !!roomBlock ||
    !!app.accountAccessRequired ||
    app.status !== "online" ||
    pending ||
    app.loading.sessionHistory;
  const nativeConnections =
    !inRoom && app.nativeModelSelection && app.nativeModelCatalog?.sessionId === sessionId
      ? app.nativeModelCatalog.connections
      : undefined;
  const externalModels = (app.runtimeModels ?? []).filter(
    (model) => !inRoom || model.kind === room?.kind,
  );
  // A current mode or a legacy setter cannot authorize an alternative.
  const target: ComposerTarget | undefined = inRoom
    ? room && { id: room.id, kind: room.kind }
    : !app.activeRoomId && app.activeSessionId === sessionId
      ? { id: sessionId, kind: "work" }
      : undefined;
  const turnModels =
    !inRoom && writable && sameTarget(target, app.composerCatalog?.target)
      ? app.composerCatalog?.models
      : undefined;
  const modeOptions = permissionChoices(
    sameTarget(target, approval?.target) ? approval : undefined,
  );
  const modeLabel = modeOptions.find((option) => option.value === mode)?.label;
  const selectedNative =
    composer.model?.kind === "native"
      ? nativeConnections?.find((item) => item.id === composer.model?.id)
      : undefined;
  const turnCount = turnModels?.reduce((sum, model) => sum + (model.efforts?.length ?? 0), 0) ?? 0;
  const baseline = !composer.model ? turnModels?.find((model) => model.sessionEffort) : undefined;
  const named = (key: string) =>
    modelName(
      key,
      externalModels,
      [...(nativeConnections ?? []), ...(turnModels ?? [])],
      configuration,
    );
  const effort = selectedNative
    ? configuredEffort(selectedNative, configuration)
    : composer.model
      ? undefined
      : (echo.effort ??
        (!echo.model || echo.model === baseline?.id ? baseline?.sessionEffort : undefined));
  // No row of this Session names a model. Say why instead of a word that means nothing.
  const readFailed = work?.phase === "error" || app.workSessionRead?.status === "error";
  const unknownModel =
    work?.phase === "fresh"
      ? "newSessionModel"
      : row
        ? "chooseModel"
        : readFailed
          ? "modelUnavailable"
          : "modelLoading";
  const modelLabel = inRoom
    ? (externalModels.find((item) => item.key === room?.modelKey)?.label ??
      room?.modelKey ??
      t("cliDefaultModel"))
    : [
        // A valid draft choice first, then the Session's own next-turn model.
        selectedNative?.label ??
          composer.model?.label ??
          (echo.model && named(echo.model)) ??
          baseline?.label ??
          (session?.model && named(session.model)) ??
          t(unknownModel),
        composer.model?.kind === "turn" ? composer.model.effort : effort,
        composer.model?.kind === "turn" && t("nextMessageOnly"),
        !composer.model && echo.effective && t("modelInEffect", { model: named(echo.effective) }),
      ]
        .filter(Boolean)
        .join(" · ");
  const canModel = inRoom
    ? roomModelSupported && !!room && !room.observing
    : writable &&
      (!!turnModels?.length ||
        !!composer.model ||
        (!!app.refreshRuntimeModels && (!!app.nativeModelSelection || externalModels.length > 0)));
  const canMode =
    !!modeLabel &&
    !app.accountAccessRequired &&
    app.status === "online" &&
    (inRoom ? room?.id === sessionId && !room.observing : writable);
  // A confirmation never survives a disconnect, capability change or busy turn.
  useEffect(() => {
    if (!canMode || blocked || confirmBypass !== approval) setConfirmBypass(undefined);
    if (!canMode && panel === "permission") setPanel(null);
  }, [canMode, blocked, approval, confirmBypass, panel]);
  const close = () => {
    setPanel(null);
    setConfirmBypass(undefined);
  };
  const choose = (model?: PhoneModelChoice) => {
    const perTurn =
      !inRoom && (model?.kind === "turn" || (!model && composer.model?.kind === "turn"));
    if (!canModel || (perTurn ? turnBlocked : blocked) || !roomModelSupported) return;
    close();
    if (inRoom) {
      const next = model?.id ?? null;
      if (next !== (room?.modelKey ?? null)) app.setCcRoomModel?.(next);
      return;
    }
    // The Desktop switches the same Session between native and CLI models.
    composer.model =
      model && model.kind !== "turn" && row ? { ...model, base: sessionRowModel(row) } : model;
    onChange();
  };
  const applyMode = (next: Mode) => {
    if (
      !canMode ||
      blocked ||
      next === mode ||
      !modeOptions.some((option) => option.value === next)
    )
      return;
    if (next === "bypassPermissions" && confirmBypass !== approval) return;
    approval?.request(next);
    close();
  };
  const refresh = (force = false) => {
    app.refreshRuntimeModels?.(inRoom ? undefined : sessionId, force);
    app.refreshComposer?.(force);
    if (!inRoom && !row && readFailed) app.refreshSessions?.();
  };

  return (
    <View style={styles.row}>
      {canModel && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("nextModel")}
          // The last transcript stays visible through reconnect. A scoped
          // catalog request needs the Host to bind this Session again first.
          disabled={app.status !== "online" || (!inRoom && work?.phase === "ready" && !work.bound)}
          accessibilityValue={{ text: modelLabel }}
          style={[styles.chip, styles.modelChip]}
          onPress={() => {
            setPanel("model");
            refresh();
          }}
        >
          <Text style={styles.chipText} numberOfLines={2}>
            {modelLabel}
          </Text>
          <Feather name="chevron-down" size={12} color={colors.muted} />
        </Pressable>
      )}
      {!canModel && (inRoom ? room?.modelKey : (echo.model ?? session?.model)) && (
        <Text style={[styles.chipText, styles.modelChip]} numberOfLines={2}>
          {modelLabel}
        </Text>
      )}
      {app.composerChanging && <Text style={ui.muted}>{t("awaitMode")}</Text>}
      {writable && !approval && app.composerCatalog?.approvalBlocked === "desktopOnly" &&
        sameTarget(target, app.composerCatalog.target) && (
        <Text style={ui.muted}>{t("permissionOnComputer")}</Text>
      )}
      {canMode && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("permissionMode")}
          accessibilityValue={{ text: modeLabel }}
          style={styles.chip}
          onPress={() => setPanel("permission")}
        >
          <Feather
            name="shield"
            size={18}
            color={mode === "bypassPermissions" ? colors.warn : colors.muted}
          />
          {!canModel && (
            <Text style={styles.chipText} numberOfLines={1}>
              {modeLabel}
            </Text>
          )}
        </Pressable>
      )}
      {onDetails && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("conversationDetails")}
          onPress={onDetails}
          style={styles.details}
        >
          <Feather name="more-horizontal" size={18} color={colors.muted} />
        </Pressable>
      )}
      <Modal
        transparent
        visible={panel === "model" ? canModel : panel === "permission" && canMode}
        animationType="slide"
        onRequestClose={close}
      >
        <View style={styles.backdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} />
          <View
            style={[styles.sheet, { paddingBottom: Math.max(16, inset.bottom) }]}
            accessibilityViewIsModal
          >
            <View style={styles.header}>
              <Text style={[ui.title, { flex: 1 }]}>
                {t(panel === "model" ? "nextModel" : "permissionMode")}
              </Text>
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                <Text style={ui.ghostText}>{t("close")}</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
              {blocked && (turnBlocked || !turnModels?.length) && (
                <Text style={ui.muted}>{roomBlock ?? t("settingsWhenIdle")}</Text>
              )}
              {panel === "model" ? (
                <>
                  {!roomModelSupported && <Text style={ui.muted}>{t("roomModelUnsupported")}</Text>}
                  <Option
                    label={inRoom ? t("cliDefaultModel") : t("useSessionModel")}
                    selected={inRoom ? !room?.modelKey : !composer.model}
                    disabled={
                      (composer.model?.kind === "turn" ? turnBlocked : blocked) ||
                      !roomModelSupported
                    }
                    onPress={() => choose()}
                  />
                  <ModelGroup
                    title={t("turnEffort")}
                    count={turnCount}
                    selected={
                      composer.model?.kind === "turn"
                        ? [composer.model.label, composer.model.effort].join(" · ")
                        : undefined
                    }
                  >
                    {(expanded) =>
                      expanded &&
                      turnModels?.map(({ label, id, efforts = [], revision }) =>
                        efforts.map((effort) => (
                          <Option
                            key={JSON.stringify([id, effort])}
                            label={[label, id, effort].join(" · ")}
                            selected={
                              composer.model?.kind === "turn" &&
                              composer.model.id === id &&
                              composer.model.revision === revision &&
                              composer.model.effort === effort
                            }
                            disabled={turnBlocked}
                            onPress={() => choose({ kind: "turn", label, id, effort, revision })}
                          />
                        )),
                      )
                    }
                  </ModelGroup>
                  <ModelGroup
                    title={t("desktopConnections")}
                    count={nativeConnections?.length ?? 0}
                    selected={selectedNative?.label}
                  >
                    {(expanded) =>
                      expanded && (
                        <>
                          {nativeConnections?.some((model) =>
                            configuredEffort(model, configuration),
                          ) && <Text style={ui.muted}>{t("connectionEffort")}</Text>}
                          {nativeConnections?.map((model) => (
                            <Option
                              key={model.id}
                              label={[model.label, model.id, configuredEffort(model, configuration)]
                                .filter(Boolean)
                                .join(" · ")}
                              selected={
                                composer.model?.kind === "native" && composer.model.id === model.id
                              }
                              disabled={blocked}
                              onPress={() => choose({ kind: "native", ...model })}
                            />
                          ))}
                        </>
                      )
                    }
                  </ModelGroup>
                  {groupModelOptions(externalModels, (item) =>
                    item.kind === "codex" ? "Codex" : "Claude Code",
                  ).map((group) => (
                    <ModelGroup
                      key={group.provider}
                      title={group.provider}
                      count={group.options.length}
                      selected={
                        group.options.find(
                          (item) =>
                            item.key ===
                            (inRoom
                              ? room?.modelKey
                              : composer.model?.kind === "external"
                                ? composer.model.id
                                : undefined),
                        )?.label
                      }
                    >
                      {(expanded) =>
                        group.options
                          .slice(0, expanded ? undefined : 3)
                          .map((model) => (
                            <Option
                              key={model.key}
                              label={model.label}
                              selected={
                                inRoom
                                  ? room?.modelKey === model.key
                                  : composer.model?.kind === "external" &&
                                    composer.model.id === model.key
                              }
                              disabled={blocked || !roomModelSupported}
                              onPress={() =>
                                choose({ kind: "external", id: model.key, label: model.label })
                              }
                            />
                          ))
                      }
                    </ModelGroup>
                  ))}
                  {externalProvider && !inRoom && !nativeConnections && onNewNativeSession && (
                    <Pressable
                      accessibilityRole="button"
                      style={ui.ghostButton}
                      disabled={blocked}
                      onPress={() => {
                        close();
                        onNewNativeSession();
                      }}
                    >
                      <Text style={ui.ghostText}>{t("newDefaultModelSession")}</Text>
                    </Pressable>
                  )}
                  {app.runtimeModelsLoading && <Text style={ui.muted}>{t("loadingModels")}</Text>}
                  {app.runtimeModelsError && (
                    <Text accessibilityRole="alert" style={ui.muted}>
                      {app.runtimeModelsError}
                    </Text>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    style={styles.option}
                    disabled={app.status !== "online" || app.runtimeModelsLoading}
                    onPress={() => refresh(true)}
                  >
                    <Text style={ui.ghostText}>{t("refreshModels")}</Text>
                  </Pressable>
                </>
              ) : (
                <>
                  {modeOptions.map(({ value, label, description, risk }) => (
                    <Option
                      key={value}
                      label={label}
                      description={description}
                      danger={risk === "high" || value === "bypassPermissions"}
                      selected={value === mode}
                      disabled={blocked}
                      onPress={() => {
                        if (blocked || value === mode) return;
                        setConfirmBypass(value === "bypassPermissions" ? approval : undefined);
                        if (value !== "bypassPermissions") applyMode(value);
                      }}
                    />
                  ))}
                  {confirmBypass && confirmBypass === approval && (
                    <View style={styles.confirm}>
                      <Text style={ui.text}>
                        {t(
                          confirmBypass.target.kind === "codex"
                            ? "codexBypassCaution"
                            : confirmBypass.target.kind === "claude-code"
                              ? "claudeBypassCaution"
                              : "workBypassCaution",
                        )}
                      </Text>
                      <View style={styles.header}>
                        <Pressable
                          accessibilityRole="button"
                          style={ui.ghostButton}
                          onPress={() => setConfirmBypass(undefined)}
                        >
                          <Text style={ui.ghostText}>{t("cancel")}</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          style={ui.button}
                          disabled={blocked}
                          onPress={() => {
                            if (blocked) return;
                            applyMode("bypassPermissions");
                            setConfirmBypass(undefined);
                          }}
                        >
                          <Text style={ui.buttonText}>{t("confirmSwitch")}</Text>
                        </Pressable>
                      </View>
                    </View>
                  )}
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  suggestions: { flexGrow: 0, maxHeight: 136 },
  suggestion: {
    minHeight: 48,
    gap: 3,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },

  row: { ...ui.row, flex: 1, minWidth: 0 },
  chip: { ...ui.row, minHeight: 44, minWidth: 44, justifyContent: "center", gap: 4 },
  modelChip: { flex: 1, minWidth: 0, justifyContent: "flex-start", paddingLeft: 6 },
  chipText: { fontSize: 14, lineHeight: 19, fontWeight: "600", color: colors.text, flexShrink: 1 },
  details: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: "auto",
  },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#0008" },
  sheet: {
    padding: 16,
    paddingBottom: 32,
    maxHeight: "80%",
    backgroundColor: colors.panel,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  header: { ...ui.row, justifyContent: "space-between", gap: 8 },
  list: { marginTop: 8 },
  section: { ...ui.muted, marginTop: 12, marginBottom: 6 },
  option: {
    minHeight: 44,
    ...ui.row,
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 6,
  },
  check: { color: colors.accent, fontWeight: "700" },
  disabled: { opacity: 0.5 },
  confirm: { padding: 10, gap: 10, backgroundColor: colors.panelAlt, borderRadius: 10 },
});
