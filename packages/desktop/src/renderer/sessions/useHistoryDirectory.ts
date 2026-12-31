import { withCurrentProjection } from "../../shared/current-projection.js";
import { useEffect, useRef, useState } from "react";
import type { DirectoryView, Hello, SessionClient } from "@cjhyy/code-shell-session-client";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { installDesktopSessions } from "../session-connection";

export type HistoryRow = SessionDirectoryEntry;
type Listing = {
  client?: SessionClient;
  sessions: HistoryRow[] | null;
  refreshing: boolean;
  error?: unknown;
  unavailable?: boolean;
  denied?: boolean;
  generation: number;
};
type Directory = { view: DirectoryView; ids: string[] };
const initial: Listing = { sessions: null, refreshing: true, generation: 0 };
function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

// Own the directory only for this page and physical binding. A mutation
// already accepted by the bridge can finish after navigation.
export function connectDirectory(publish: (listing: Listing, projects?: string[]) => void) {
  const owner = installDesktopSessions(),
    client = owner.client;
  let hello: Hello | undefined, directory: Directory | undefined;
  let waiting = true,
    generation = 0,
    loading = false,
    loaded = false,
    disposed = false,
    writes = 0;
  let failure: unknown;
  function clear() {
    directory?.view.close();
    directory = undefined;
    loading = false;
    loaded = false;
    generation++;
  }
  function sample() {
    if (disposed || (waiting && !client.hello)) return;
    waiting = false;
    if (hello !== client.hello) {
      clear();
      hello = client.hello;
      failure = undefined;
      if (hello) {
        void refresh();
        return;
      }
    }
    const error = failure ?? directory?.view.error;
    const unavailable =
      !hello ||
      errorCode(error) === -32010 ||
      errorCode(error) === -32012 ||
      directory?.ids.some((id) => directory?.view.version(id) === undefined);
    const sessions = loaded
      ? (directory?.ids.flatMap((id) => directory!.view.rows(id)) ?? [])
      : null;
    publish(
      {
        generation,
        client,
        sessions: unavailable && !sessions?.length ? null : sessions,
        refreshing: loading || !!directory?.view.loading,
        error,
        unavailable,
        denied: errorCode(error) === -32010,
      },
      directory?.ids ?? [],
    );
  }
  async function refresh() {
    if (loading || !hello || disposed) return false;
    const binding = hello;
    loading = true;
    failure ??= directory?.view.error;
    sample();
    try {
      const ids = (await client.projects()).map((p) => p.projectId).sort();
      if (disposed || binding !== client.hello) return false;
      if (JSON.stringify(directory?.ids) !== JSON.stringify(ids)) {
        directory?.view.close();
        loaded = false;
        directory = ids.length
          ? {
              ids,
              view: client.createDirectory(ids, {
                global: true,
                includeArchived: true,
                limit: 64,
                complete: true,
              }),
            }
          : undefined;
      }
      const view = directory?.view;
      if (view && loaded) {
        // Re-subscribing while the first turn commits may report a busy
        // snapshot. Keep the workbench mounted until this refresh settles.
        await withCurrentProjection(
          () => {
            if (disposed || binding !== client.hello || view !== directory?.view)
              throw Error("Desktop Session changed");
          },
          () => view.refresh(),
        );
      } else await view?.refresh();
      if (binding !== client.hello || disposed) return false;
      failure = undefined;
      loaded = true;
      return true;
    } catch (error) {
      if (binding !== client.hello || disposed) return false;
      if (errorCode(error) === -32010) clear();
      failure = error;
      return false;
    } finally {
      if (binding === client.hello && !disposed) {
        loading = false;
        sample();
      }
    }
  }
  const stop = client.observe(sample);
  void owner.ready().then(sample, () => {
    if (!disposed && !client.hello) {
      waiting = false;
      failure = Error("Session unavailable");
      sample();
    }
  });
  function release() {
    if (disposed && !writes) {
      stop();
      clear();
      owner.dispose();
    }
  }
  function row(id: string) {
    if (!directory || !hello || hello !== client.hello) return;
    for (const project of directory.ids) {
      const match = directory.view.rows(project).find((s) => s.sessionId === id);
      if (match) return match;
    }
  }
  return {
    refresh,
    row,
    async rename(
      id: string,
      customTitle: string | null,
      operationId: string,
      notify?: (id: string, title: string) => void,
    ) {
      const before = row(id);
      if (!before || disposed) return;
      writes++;
      try {
        const receipt = await client.updateMeta({
          hostId: before.hostId,
          sessionId: id,
          customTitle,
          operationId,
        });
        const latest = row(id);
        if (
          latest &&
          latest.projectId === before.projectId &&
          receipt.session.projectId === before.projectId
        )
          notify?.(id, latest.title);
      } finally {
        writes--;
        release();
      }
    },
    async remove(id: string, notify?: (id: string) => void) {
      const binding = hello;
      if (!row(id) || disposed) return;
      writes++;
      try {
        if ((await window.codeshell.deleteSession(id)) === false) return;
        if (client.hello === binding) {
          notify?.(id);
          await refresh();
        }
      } finally {
        writes--;
        release();
      }
    },
    dispose() {
      disposed = true;
      release();
    },
  };
}

export function useHistoryDirectory() {
  const [listing, set] = useState(initial);
  const [attempt, retry] = useState(0);
  const ref = useRef<ReturnType<typeof connectDirectory> | null>(null);
  useEffect(() => {
    try {
      const handle = connectDirectory((listing) => set(listing));
      ref.current = handle;
      return () => {
        ref.current = null;
        handle.dispose();
      };
    } catch {
      set({ ...initial, refreshing: false, unavailable: true });
    }
  }, [attempt]);
  return {
    ...listing,
    ref,
    refresh: () => {
      if (!listing.client?.hello || !ref.current) {
        set(initial);
        retry((v) => v + 1);
        return Promise.resolve(false);
      }
      return ref.current.refresh();
    },
  };
}
