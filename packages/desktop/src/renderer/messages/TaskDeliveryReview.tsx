import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DELIVERY_PAGE_SIZE,
  type ReviewDeliveryPage,
  type ShellDeliverySelector,
  type ReviewDeliveryRequest,
  type ReviewGitDiffRepository,
} from "../../shared/review";
import { UnifiedDiffViewer } from "../diff/UnifiedDiffViewer";
import { useT } from "../i18n/I18nProvider";
import { useLocalRuntimeActions } from "../runtime/RuntimeCapabilities";

type Props = {
  parentSessionId: string;
  recent?: boolean;
} & (
  | { delivery: { childSessionId: string; id: string }; job?: never; shell?: never }
  | { delivery?: never; job: { id: string; startedAt: number }; shell?: never }
  | { delivery?: never; job?: never; shell: ShellDeliverySelector }
);

const lastDeliveryKey = (sessionId: string) => "codeshell.review.delivery." + sessionId;
const deliveryChanged = "codeshell:review-delivery-changed";

// Remember only an opaque lookup key after a successful Host read. Opening it
// always rechecks the Session and reloads the receipt, even after a restart.
function lastDelivery(parentSessionId: string): Props | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(lastDeliveryKey(parentSessionId)) ?? "null");
    if (
      saved?.kind === "shell-delivery" &&
      typeof saved.workRef === "string" &&
      Number.isSafeInteger(saved.startedAt)
    ) {
      return { parentSessionId, shell: { workRef: saved.workRef, startedAt: saved.startedAt } };
    }
    if (
      saved?.kind === "drive-delivery" &&
      typeof saved.jobId === "string" &&
      Number.isSafeInteger(saved.startedAt)
    ) {
      return { parentSessionId, job: { id: saved.jobId, startedAt: saved.startedAt } };
    }
    if (
      saved?.kind === "delivery" &&
      typeof saved.childSessionId === "string" &&
      typeof saved.deliveryId === "string"
    ) {
      return {
        parentSessionId,
        delivery: { childSessionId: saved.childSessionId, id: saved.deliveryId },
      };
    }
  } catch {
    // The original delivery card also works without browser storage.
  }
}

export function RecentTaskDelivery({ sessionId }: { sessionId: string }) {
  const local = useLocalRuntimeActions();
  const [saved, setSaved] = useState<Props>();
  useEffect(() => {
    if (!local) return;
    const read = () => setSaved(lastDelivery(sessionId));
    read();
    window.addEventListener(deliveryChanged, read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener(deliveryChanged, read);
      window.removeEventListener("storage", read);
    };
  }, [local, sessionId]);
  return local && saved?.parentSessionId === sessionId ? (
    <TaskDeliveryReview {...saved} recent />
  ) : null;
}

export function TaskDeliveryReview(props: Props) {
  const { t, lang } = useT();
  const [open, setOpen] = useState(false);
  const local = useLocalRuntimeActions();
  if (!local) return null;
  return (
    <>
      <button
        type="button"
        title={t("msg.agent.reviewDelivery")}
        className={props.recent ? "text-xs underline underline-offset-2" : "cs-agent-transcript"}
        onClick={() => setOpen(true)}
      >
        {props.recent
          ? lang === "zh"
            ? "上次任务提交范围"
            : "Last task range"
          : lang === "zh"
            ? "完整任务改动"
            : "Full task changes"}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="flex h-[82vh] w-[min(92vw,75rem)] max-w-none min-w-0 flex-col"
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle>
              {lang === "zh" ? "完整任务改动" : "Full task changes"} ·{" "}
              {t("msg.agent.reviewDeliveryRange")}
            </DialogTitle>
          </DialogHeader>
          {open && <TaskDeliveryDiff {...props} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function TaskDeliveryDiff({ parentSessionId, delivery, job, shell }: Props) {
  const jobId = job?.id;
  const startedAt = job?.startedAt ?? shell?.startedAt;
  const workRef = shell?.workRef;
  const childSessionId = delivery?.childSessionId;
  const deliveryId = delivery?.id;
  const selector = useMemo<ReviewDeliveryRequest>(
    () =>
      workRef !== undefined
        ? { kind: "shell-delivery", workRef, startedAt: startedAt! }
        : jobId !== undefined
          ? { kind: "drive-delivery", jobId, startedAt: startedAt! }
          : { kind: "delivery", childSessionId: childSessionId!, deliveryId: deliveryId! },
    [jobId, startedAt, childSessionId, deliveryId, workRef],
  );
  // Changing owner, delivery or job generation starts a new viewer and filters.
  return (
    <DeliveryRange
      key={JSON.stringify([parentSessionId, selector])}
      sessionId={parentSessionId}
      selector={selector}
    />
  );
}

function DeliveryRange({
  sessionId,
  selector,
}: {
  sessionId: string;
  selector: ReviewDeliveryRequest;
}) {
  const { t, lang } = useT();
  const zh = lang === "zh";
  const [page, setPage] = useState<ReviewDeliveryPage>({ filter: "all", offset: 0, path: "" });
  const [path, setPath] = useState("");
  const [loaded, setLoaded] = useState<{
    page: ReviewDeliveryPage;
    repository?: ReviewGitDiffRepository;
    error?: string;
  }>();
  useEffect(() => {
    let current = true;
    void window.codeshell
      .getReviewDiff(sessionId, { ...selector, page })
      .then((result) => {
        if (!current) return;
        const repository = result.repositories[0];
        if (!repository?.delivery || result.errors.length)
          throw new Error(result.errors[0]?.message);
        setLoaded({ page, repository });
        try {
          const key = lastDeliveryKey(sessionId);
          const encoded = JSON.stringify(selector);
          if (localStorage.getItem(key) !== encoded) {
            localStorage.setItem(key, encoded);
            window.dispatchEvent(new Event(deliveryChanged));
          }
        } catch {
          // Storage is optional.
        }
      })
      .catch((failure: unknown) => {
        if (current)
          setLoaded({ page, error: failure instanceof Error ? failure.message : String(failure) });
      });
    return () => {
      current = false;
    };
  }, [sessionId, selector, page]);

  const current = loaded?.page === page ? loaded : undefined;
  // This component is keyed by delivery. Its immutable identity and manifest
  // count stay visible between pages. A failed read clears both.
  const repository = loaded?.repository;
  const info = repository?.delivery;
  const stats = info?.page;
  const sameFilter = loaded?.page.filter === page.filter && loaded.page.path === page.path;
  const step = page.single ? 1 : DELIVERY_PAGE_SIZE;
  const filterLabels = {
    all: zh ? "全部" : "All",
    exclude: zh ? "排除删除" : "Exclude deletions",
    only: zh ? "仅看删除" : "Only deletions",
  };
  const filter = (value: ReviewDeliveryPage["filter"]) =>
    setPage({ filter: value, offset: 0, path: value === "all" ? "" : path });
  return (
    <>
      {info && repository && (
        <div className="max-h-[30vh] shrink-0 space-y-1 overflow-auto break-all text-xs">
          <p className="font-medium">
            {zh ? "交付工作树" : "Task worktree"} · {info.worktree}
          </p>
          {info.worktree !== (info.sessionRoot ?? repository.repoRoot) && (
            <p className="text-status-warn">
              {zh ? "与会话工作树不同" : "Different from the Session checkout"} ·{" "}
              {info.sessionRoot ?? repository.repoRoot}
            </p>
          )}
          {info.worktree !== repository.repoRoot && (
            <p>
              {zh ? "授权读取仓库" : "Authorized repository"} · {repository.repoRoot}
            </p>
          )}
          <p className="font-mono">
            {info.branch} · {info.baseRef}..{info.headRef}
          </p>
          {selector.kind === "shell-delivery" && (
            <p>
              {zh
                ? "仅含专属工作树在执行期间的提交差异，不含树外或未提交改动，无法区分其他写入者。"
                : "Commits in the dedicated checkout during execution only. Excludes outside and uncommitted changes. Other writers cannot be distinguished."}
            </p>
          )}
          {info.hasUncommittedChanges && (
            <p className="text-status-warn">{t("msg.agent.reviewDeliveryDirty")}</p>
          )}
          {stats ? (
            <p role="status" className="tabular-nums">
              {zh
                ? `共 ${info.totalFiles} 个文件（删除 ${stats.deletions}）`
                : `${info.totalFiles} files (${stats.deletions} deleted)`}
              {sameFilter && (zh ? ` · 匹配 ${stats.matches}` : ` · ${stats.matches} matched`)}
              {zh
                ? ` · 已显示 ${current ? stats.shown : 0}`
                : ` · ${current ? stats.shown : 0} shown`}
              {sameFilter &&
                (zh
                  ? ` · 已排除 ${info.totalFiles - stats.matches}`
                  : ` · ${info.totalFiles - stats.matches} excluded`)}
              {" · "}
              {filterLabels[page.filter]}
              {page.path && " · " + page.path}
            </p>
          ) : (
            <p>{t("panels.review.fileCount", { count: info.totalFiles })}</p>
          )}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
        {current && stats && (
          <>
            <input
              className="h-7 min-w-40 flex-1 rounded-md border border-border bg-background px-2"
              value={path}
              maxLength={1024}
              aria-label={zh ? "删除路径包含" : "Deleted path contains"}
              placeholder={zh ? "删除路径包含（可选）" : "Deleted path contains (optional)"}
              onChange={(event) => setPath(event.target.value)}
            />
            {(["all", "exclude", "only"] as const).map((value) => (
              <Button
                key={value}
                variant={page.filter === value ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={page.filter === value}
                onClick={() => filter(value)}
              >
                {filterLabels[value]}
              </Button>
            ))}
            {info?.pageError && !page.single && stats.matches > 1 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPage({ ...page, single: true })}
              >
                {zh ? "逐文件查看" : "Read one file at a time"}
              </Button>
            )}
            {stats.matches > step && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!page.offset}
                  onClick={() => setPage({ ...page, offset: Math.max(0, page.offset - step) })}
                >
                  {zh ? "上一页" : "Previous"}
                </Button>
                <span>
                  {page.offset + 1}–{Math.min(page.offset + step, stats.matches)} / {stats.matches}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page.offset + step >= stats.matches}
                  onClick={() => setPage({ ...page, offset: page.offset + step })}
                >
                  {zh ? "下一页" : "Next"}
                </Button>
              </>
            )}
          </>
        )}
        <Button variant="outline" size="sm" onClick={() => setPage({ ...page })}>
          {t("msg.agent.reviewDeliveryRefresh")}
        </Button>
      </div>
      {!current ? (
        <p role="status">{t("msg.agent.reviewDeliveryLoading")}</p>
      ) : current.error !== undefined || info?.pageError ? (
        <p role="alert">
          {t("msg.agent.reviewDeliveryUnavailable")} {current.error ?? info?.pageError}
        </p>
      ) : stats?.matches === 0 && info && info.totalFiles > 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {zh ? "没有符合筛选条件的文件" : "No files match this filter"}
        </p>
      ) : repository ? (
        <UnifiedDiffViewer
          cwd={repository.repoRoot}
          diffText={repository.diff}
          viewOnly
          manifestCount={stats?.shown}
          scrollClassName="flex-1"
        />
      ) : null}
    </>
  );
}
