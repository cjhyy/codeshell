import { useAccountFeature, openAccountSettings } from "../account/useAccountFeature";
import { AccountFeatureEntry } from "../account/AccountFeatureEntry";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, Loader2, Monitor } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { CloudProjectManager, type CloudSandboxSource } from "./CloudProjectManager";
import { useT } from "../i18n";
import { useCloudDialogFocus, type CloudFocusLease } from "./useCloudDialogFocus";
import type { CloudProjectBinding } from "../../shared/project-runtime";

const CLOUD_ADDRESS_KEY = "codeshell.cloud-workbench.v1";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreateLocal: () => Promise<void>;
  cloudBindings?: CloudProjectBinding[];
  sandboxSource?: CloudSandboxSource;
  onOpenCloudProject?: (binding: CloudProjectBinding) => Promise<void>;
}

/** Own the chooser lifecycle shared by App's sidebar, composer and native menu. */
export function useNewProjectDialog(
  onCreateLocal: () => Promise<void>,
  cloud: Pick<Props, "cloudBindings" | "onOpenCloudProject" | "sandboxSource"> = {},
) {
  const [open, setOpen] = useState(false);
  const openNewProject = useCallback(() => setOpen(true), []);
  useEffect(
    () =>
      window.codeshell.onMenuEvent((event) => {
        if (event === "add-project") openNewProject();
      }),
    [openNewProject],
  );
  return [
    openNewProject,
    <NewProjectDialog
      open={open}
      onOpenChange={setOpen}
      onCreateLocal={onCreateLocal}
      {...cloud}
    />,
  ] as const;
}

/** One location chooser shared by the sidebar, composer and native File menu. */
export function NewProjectDialog({
  open,
  onOpenChange,
  onCreateLocal,
  cloudBindings = [],
  sandboxSource,
  onOpenCloudProject,
}: Props) {
  const { t } = useT();
  const cloudFeature = useAccountFeature("cloud.projects");
  const [location, setLocation] = useState<"choose" | "cloud">("choose");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const projectPendingRef = useRef(false);
  const cloudPendingRef = useRef(false);
  const composingRef = useRef(false);
  const localRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const focus = useCloudDialogFocus(contentRef);
  const returnFocus = useRef<CloudFocusLease | null>(null);

  useEffect(() => {
    if (!open) return;
    setLocation("choose");
    void window.codeshell.accountFeatures?.refresh().catch(() => undefined);
    setError(null);
    composingRef.current = false;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    try {
      setAddress(
        cloudFeature.params?.cloudOrigin ?? window.localStorage.getItem(CLOUD_ADDRESS_KEY) ?? "",
      );
    } catch {
      setAddress("");
    }
  }, [open, cloudFeature.params?.cloudOrigin]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (location === "choose") localRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, location]);

  const cloudBusy = useCallback((next: boolean) => {
    cloudPendingRef.current = next;
    pendingRef.current = next || projectPendingRef.current;
    setBusy(pendingRef.current);
  }, []);

  const openProject = async (operation: () => Promise<void>) => {
    if (pendingRef.current) return;
    const lease = focus.capture();
    let opened = false;
    projectPendingRef.current = true;
    pendingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
      opened = true;
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      projectPendingRef.current = false;
      pendingRef.current = cloudPendingRef.current;
      setBusy(pendingRef.current);
      if (opened) focus.discard(lease);
      else focus.recover(lease, () => localRef.current ?? contentRef.current);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pendingRef.current && onOpenChange(next)}>
      <DialogContent
        ref={focus.attachScope}
        className="flex min-h-0 min-w-0 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col overflow-hidden sm:max-w-md"
        onOpenAutoFocus={() => {
          focus.discard(returnFocus.current);
          returnFocus.current = focus.capture(true);
        }}
        onEscapeKeyDown={(event) => {
          if (composingRef.current || event.isComposing || event.keyCode === 229 || busy)
            event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focus.restoreReturn(returnFocus.current);
          returnFocus.current = null;
        }}
      >
        <DialogHeader className="min-w-0 shrink-0 pr-6 [overflow-wrap:anywhere]">
          <DialogTitle>{t("sidebar.addProject")}</DialogTitle>
          <DialogDescription>
            {t(location === "choose" ? "sidebar.projectLocation" : "sidebar.cloudHint")}
          </DialogDescription>
        </DialogHeader>
        <div
          data-cloud-dialog-scroll
          role="region"
          aria-label={t(location === "choose" ? "sidebar.projectLocation" : "sidebar.cloudHint")}
          tabIndex={0}
          className="min-h-0 min-w-0 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]"
        >
          {location === "choose" ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
              <Button
                ref={localRef}
                type="button"
                variant="outline"
                className="h-auto justify-start gap-3 whitespace-normal rounded-xl p-4 text-left"
                aria-label={t("sidebar.thisComputer")}
                disabled={busy}
                onClick={() => void openProject(onCreateLocal)}
              >
                {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Monitor aria-hidden />}
                <span>
                  <span className="block font-medium">{t("sidebar.thisComputer")}</span>
                  <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">
                    {t("sidebar.thisComputerHint")}
                  </span>
                </span>
              </Button>
              <AccountFeatureEntry
                feature={cloudFeature}
                label={t("sidebar.cloud")}
                className="h-auto justify-start gap-3 whitespace-normal rounded-xl p-4 text-left"
                onSignIn={() => {
                  onOpenChange(false);
                  openAccountSettings();
                }}
              >
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto justify-start gap-3 whitespace-normal rounded-xl p-4 text-left"
                  aria-label={t("sidebar.cloud")}
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setLocation("cloud");
                  }}
                >
                  <Cloud aria-hidden />
                  <span>
                    <span className="block font-medium">{t("sidebar.cloud")}</span>
                    <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">
                      {t("sidebar.cloudProjectHint")}
                    </span>
                  </span>
                </Button>
              </AccountFeatureEntry>
              {error && (
                <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
              {cloudFeature.state !== "hidden" &&
                cloudBindings.length > 0 &&
                onOpenCloudProject && (
                  <section
                    className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2"
                    aria-label={t("sidebar.linkedCloudProjects")}
                  >
                    <p className="text-sm font-medium">{t("sidebar.linkedCloudProjects")}</p>
                    {cloudBindings.map((binding) => (
                      <Button
                        key={binding.id}
                        type="button"
                        variant="outline"
                        className="h-auto min-w-0 justify-start gap-3 whitespace-normal p-3 text-left"
                        aria-label={t("sidebar.openLinkedCloudProject", {
                          name: binding.remoteProjectName,
                        })}
                        disabled={busy || cloudFeature.state !== "ready"}
                        onClick={() => {
                          if (cloudFeature.state === "ready")
                            void openProject(() => onOpenCloudProject(binding));
                        }}
                      >
                        <Cloud className="shrink-0" aria-hidden />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="block">{binding.remoteProjectName}</span>
                          <span className="block text-xs font-normal text-muted-foreground">
                            {binding.environmentName} · {binding.origin}
                          </span>
                        </span>
                      </Button>
                    ))}
                    {error && (
                      <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
                        {error}
                      </p>
                    )}
                  </section>
                )}
              <fieldset disabled={busy} className="min-w-0">
                <CloudProjectManager
                  sandboxSource={sandboxSource}
                  initialAddress={address}
                  onBusyChange={cloudBusy}
                  onSignIn={() => {
                    onOpenChange(false);
                    openAccountSettings();
                  }}
                  onBack={() => {
                    setError(null);
                    setLocation("choose");
                  }}
                  onOpened={(origin) => {
                    try {
                      window.localStorage.setItem(CLOUD_ADDRESS_KEY, `${origin}/`);
                    } catch {
                      /* Optional bookmark. */
                    }
                    onOpenChange(false);
                  }}
                />
              </fieldset>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
