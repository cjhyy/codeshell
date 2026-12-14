import React from "react";
import { RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { SimpleSelect } from "@/components/ui/simple-select";
import { useT } from "../i18n";
import type { RuntimeBase } from "../../shared/profile-runtime-bases";

export interface StarterBaseChoice {
  base: RuntimeBase;
  /** Directory model key (what the model picker would send). */
  modelKey: string;
  /** Model id as stored in a profile preference. */
  model: string;
}

interface Props {
  bases: readonly RuntimeBase[];
  disabled?: boolean;
  /** Start a no-digital-human Session on this base through the real create path. */
  onDirectUse: (choice: StarterBaseChoice) => void | Promise<void>;
  /** Open the existing editor with this base pre-selected. */
  onWrap: (choice: StarterBaseChoice) => void;
  onRefresh?: () => void;
}

function firstAvailable(base: RuntimeBase) {
  return base.models.find((model) => model.available) ?? base.models[0];
}

/**
 * DK-25 starter cards. Browsing, picking a model, refreshing and cancelling are
 * read-only; only "use directly" creates a Session and only a saved "wrap"
 * writes a digital human.
 */
export function StarterBaseCards({
  bases,
  disabled = false,
  onDirectUse,
  onWrap,
  onRefresh,
}: Props) {
  const { t } = useT();
  const [picked, setPicked] = React.useState<Record<string, string>>({});
  const [starting, setStarting] = React.useState<string | null>(null);
  const startLock = React.useRef(false);
  const choiceFor = (base: RuntimeBase): StarterBaseChoice | undefined => {
    const model =
      base.models.find((candidate) => candidate.key === picked[base.id]) ?? firstAvailable(base);
    return model ? { base, modelKey: model.key, model: model.model } : undefined;
  };
  const directUse = async (base: RuntimeBase) => {
    const choice = choiceFor(base);
    // One start per click burst: a double click must not create two Sessions.
    if (!choice || startLock.current) return;
    startLock.current = true;
    setStarting(base.id);
    try {
      await onDirectUse(choice);
    } finally {
      startLock.current = false;
      setStarting(null);
    }
  };

  return (
    <section
      className="mb-6 space-y-3"
      aria-label={t("digitalHumans.starter.title")}
      data-starter-bases="true"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-foreground">
            {t("digitalHumans.starter.title")}
          </h2>
          <p className="text-xs text-muted-foreground">{t("digitalHumans.starter.description")}</p>
        </div>
        {onRefresh && (
          <Button type="button" size="sm" variant="ghost" onClick={onRefresh} disabled={disabled}>
            <RefreshCw size={14} aria-hidden="true" />
            {t("digitalHumans.starter.refresh")}
          </Button>
        )}
      </div>
      {bases.length === 0 ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t("digitalHumans.starter.empty")}
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-3">
          {bases.map((base) => {
            const choice = choiceFor(base);
            const selected = base.models.find((model) => model.key === choice?.modelKey);
            const usable = base.available && selected?.available === true;
            return (
              <Card key={base.id} data-starter-base={base.id}>
                <CardHeader className="space-y-1 p-3">
                  <CardTitle className="flex items-center gap-2 text-sm">
                    {base.label}
                    {!base.available && (
                      <Badge variant="outline">{t("digitalHumans.starter.unavailable")}</Badge>
                    )}
                  </CardTitle>
                  {(base.reason || base.personaReason) && (
                    <CardDescription className="text-xs" data-starter-reason="true">
                      {base.available ? base.personaReason : base.reason}
                    </CardDescription>
                  )}
                </CardHeader>
                <CardContent className="p-3 pt-0">
                  <SimpleSelect
                    size="sm"
                    ariaLabel={t("digitalHumans.starter.model")}
                    value={choice?.modelKey ?? ""}
                    disabled={disabled || base.models.length < 2}
                    onChange={(key) => setPicked((current) => ({ ...current, [base.id]: key }))}
                    options={base.models.map((model) => ({
                      value: model.key,
                      label: model.label,
                      disabled: !model.available,
                      ...(model.reason ? { description: model.reason } : {}),
                    }))}
                  />
                </CardContent>
                <CardFooter className="gap-2 p-3 pt-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="solid"
                    title={t("digitalHumans.starter.directUseHint")}
                    disabled={disabled || !usable || starting !== null}
                    onClick={() => void directUse(base)}
                    data-starter-action="direct"
                  >
                    {t("digitalHumans.starter.directUse")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    title={base.personaReason ?? t("digitalHumans.starter.wrapHint")}
                    disabled={disabled || !usable || !base.personaReachable}
                    onClick={() => choice && onWrap(choice)}
                    data-starter-action="wrap"
                  >
                    {t("digitalHumans.starter.wrap")}
                  </Button>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
