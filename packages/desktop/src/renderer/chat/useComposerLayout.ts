import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const MAX_TEXTAREA_PX = 200;
// One-line floor for the auto-size. A mid-layout measurement (dock reflow on
// session switch) can report scrollHeight ~0; flooring here stops the box from
// collapsing to a sliver. Matches the textarea's CSS min-h backstop.
const MIN_TEXTAREA_PX = 36;

/** Watch the laid-out width as well as text. The dock may reflow after a switch. */
export function useComposerHeight(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  draft: string,
) {
  const measureComposer = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(Math.max(ta.scrollHeight, MIN_TEXTAREA_PX), MAX_TEXTAREA_PX) + "px";
  }, [textareaRef]);

  // Re-measure on content change (typing/clearing doesn't always change the
  // box's outer size, so the observer alone wouldn't catch it).
  useLayoutEffect(() => {
    measureComposer();
  }, [draft, measureComposer]);

  // Re-measure on any layout change to the textarea's own box (dock open/close,
  // session-switch reflow, window resize). Mounts once; observes the element.
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureComposer());
    ro.observe(ta);
    return () => ro.disconnect();
  }, [measureComposer, textareaRef]);
}

export function useComposerLayout({
  hasQuestions,
  contextSelectionOpen,
  variant,
  isNewChat,
  hasPendingInteraction,
  questionId,
  showStickyApproval,
  approvalId,
  queuedCount,
}: {
  hasQuestions: boolean;
  contextSelectionOpen: boolean;
  variant: "main" | "pet" | "quickChat";
  isNewChat: boolean;
  hasPendingInteraction: boolean;
  questionId?: string;
  showStickyApproval: boolean;
  approvalId?: string;
  queuedCount: number;
}) {
  const stickyQuestionRef = useRef<HTMLDivElement>(null);
  const questionDockRef = useRef<HTMLDivElement>(null);
  const questionComposerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!hasQuestions || contextSelectionOpen) return;
    const pane = questionComposerRef.current?.closest<HTMLElement>("[data-chat-variant]");
    if (!pane) return;
    // Bound the question body by its actual pane, including short side docks.
    // This changes a CSS limit only; it never resizes or focuses the textarea.
    const measure = () => pane.style.setProperty("--cs-chat-pane-height", `${pane.clientHeight}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [hasQuestions, contextSelectionOpen, variant, isNewChat]);
  useEffect(() => {
    if (
      (!hasPendingInteraction && variant !== "main") ||
      contextSelectionOpen ||
      typeof ResizeObserver === "undefined"
    )
      return;
    const newChatScroller =
      questionComposerRef.current?.closest<HTMLDivElement>(".cs-new-chat") ?? null;
    const scrollers = [
      stickyQuestionRef.current,
      questionDockRef.current,
      questionComposerRef.current?.querySelector<HTMLDivElement>(".cs-chat-composer"),
      questionComposerRef.current,
      newChatScroller,
    ].filter((element): element is HTMLDivElement => element !== null);
    const ensureFocusedVisible = (): void => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement)) return;
      // New chats nest the composer inside the welcome scroller. Align the
      // focused control from the inner scroller out so neither clips it.
      for (const scroller of scrollers) {
        if (!scroller.contains(focused)) continue;
        const bounds = scroller.getBoundingClientRect();
        const target = focused.getBoundingClientRect();
        if (bounds.height <= 0) continue;
        // A long textarea may fill the entire visible slice. Keep that slice;
        // smaller controls need to remain fully visible after a dock resize.
        if (
          target.height > bounds.height &&
          target.top < bounds.bottom &&
          target.bottom > bounds.top
        )
          continue;
        if (target.top < bounds.top) scroller.scrollTop += target.top - bounds.top;
        else if (target.bottom > bounds.bottom) scroller.scrollTop += target.bottom - bounds.bottom;
      }
    };
    const observer = new ResizeObserver(ensureFocusedVisible);
    scrollers.forEach((element) => {
      observer.observe(element);
      // Portaled menus may restore focus after the resize observer has run.
      element.addEventListener("focusin", ensureFocusedVisible);
    });
    // Queue or draft growth can move a focused action without changing the
    // already bounded scroller's size. Observe its content as well.
    const composer = questionComposerRef.current?.querySelector(".cs-chat-composer");
    if (composer) observer.observe(composer);
    ensureFocusedVisible();
    return () => {
      observer.disconnect();
      scrollers.forEach((element) => element.removeEventListener("focusin", ensureFocusedVisible));
    };
  }, [
    hasPendingInteraction,
    questionId,
    showStickyApproval,
    approvalId,
    contextSelectionOpen,
    variant,
    isNewChat,
    queuedCount,
  ]);

  return { stickyQuestionRef, questionDockRef, questionComposerRef };
}
