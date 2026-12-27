import { companionPointerRegions } from "./companion-pointer-regions.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MimiCompanionApi, MimiCompanionState } from "../../../shared/mimi-companion";

type Gesture = {
  pointerId: number;
  target: HTMLButtonElement;
  startX: number;
  startY: number;
  origin: { x: number; y: number };
  lastX: number;
  dragged: boolean;
};

function hitsInteractiveContent(x: number, y: number): boolean {
  return Boolean(
    document
      .elementFromPoint(x, y)
      ?.closest(
        ".mimi-companion__body, .mimi-companion__badge, .mimi-companion__handoff, .mimi-companion__menu",
      ),
  );
}

/** Hover, drag, click-to-chat and the context menu on the character's body.
 * Every phase is reported to the host, which yields the work while a human
 * touches the character. */
export function useCompanionGesture(options: {
  state: MimiCompanionState | null;
  visible: boolean;
  /** Opening the chat started (clear a previous error) or failed. */
  onChat(phase: "start" | "failed"): void;
}) {
  const { state, visible } = options;
  const onChat = useRef(options.onChat);
  onChat.current = options.onChat;
  const [moving, setMoving] = useState<"left" | "right" | null>(null);
  const [hovered, setHovered] = useState(false);
  const [held, setHeld] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragPosition, setDragPosition] = useState<{ x: number; y: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const mouseActive = useRef(false);
  const lastHoverAt = useRef(0);
  const hoverNeedsRefresh = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLButtonElement>(null);
  /** Last pointer position seen in this window, forwarded moves included. */
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const interaction = useCallback((phase: Parameters<MimiCompanionApi["interaction"]>[0]) => {
    if (phase !== "end") mouseActive.current = phase !== "leave";
    window.mimiCompanion.interaction(phase);
  }, []);

  useEffect(() => {
    const send = window.mimiCompanion.pointerRegions;
    if (!send) return;
    if (!visible) {
      send([]);
      return;
    }
    let previous: string | undefined;
    const report = () => {
      const regions = companionPointerRegions(document);
      const signature = JSON.stringify(regions);
      if (signature !== previous) {
        previous = signature;
        send(regions);
      }
    };
    report();
    const timer = window.setInterval(report, 125);
    return () => {
      window.clearInterval(timer);
      send([]);
    };
  }, [visible]);

  // The host cannot see whether input it sends arrives here. This receipt lets
  // it log when the page is drawn but no longer takes the pointer.
  useEffect(() => {
    let last = -Infinity;
    const receipt = () => {
      const now = performance.now();
      if (now - last < 500) return;
      last = now;
      window.mimiCompanion.inputReceived?.();
    };
    window.addEventListener("pointermove", receipt, true);
    window.addEventListener("pointerdown", receipt, true);
    return () => {
      window.removeEventListener("pointermove", receipt, true);
      window.removeEventListener("pointerdown", receipt, true);
    };
  }, []);

  const openChat = useCallback(() => {
    onChat.current("start");
    hoverNeedsRefresh.current = true;
    void window.mimiCompanion.openChat().then(
      () => {
        hoverNeedsRefresh.current = true;
        // Opening the chat hands the mouse back to the apps below. A pointer
        // still resting on her must keep her clickable, or the next click
        // without a move falls through.
        const at = pointer.current;
        if (at && !gesture.current && hitsInteractiveContent(at.x, at.y)) {
          setHovered(true);
          lastHoverAt.current = performance.now();
          hoverNeedsRefresh.current = false;
          interaction("hover");
        }
      },
      () => onChat.current("failed"),
    );
  }, [interaction]);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
    interaction("end");
    // Closing a menu outside the body must release the native mouse capture.
    // `end` alone deliberately keeps an ordinary body click interactive.
    if (!body.current?.matches(":hover")) {
      setHovered(false);
      interaction("leave");
    }
  }, [interaction]);
  useEffect(() => {
    if (!menuOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (menu.current?.contains(event.target as Node)) return;
      // The body's pointer handler has already begun a new drag/click. Do not
      // terminate that gesture while dismissing the old menu in bubbling.
      if (body.current?.contains(event.target as Node)) setMenuOpen(false);
      else closeMenu();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", escape);
    menu.current?.querySelector("button")?.focus();
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", escape);
    };
  }, [menuOpen, closeMenu]);

  const finishGesture = useCallback(
    (
      event: Pick<PointerEvent, "pointerId" | "clientX" | "clientY"> | undefined,
      cancelled: boolean,
    ) => {
      const current = gesture.current;
      if (!current || (event && current.pointerId !== event.pointerId)) return;
      gesture.current = null;
      if (current.target.hasPointerCapture(current.pointerId))
        current.target.releasePointerCapture(current.pointerId);
      setHeld(false);
      setMoving(null);
      setDragPosition(null);
      interaction("end");
      // Capture retargets pointerup to the body even when the pointer is outside.
      // Reconcile the actual hit now; a later pointerleave is not guaranteed.
      if (cancelled || !event || !hitsInteractiveContent(event.clientX, event.clientY)) {
        setHovered(false);
        interaction("leave");
      }
      if (!cancelled && !current.dragged) openChat();
    },
    [interaction, openChat],
  );
  const resetInteraction = useCallback(() => {
    if (gesture.current) finishGesture(undefined, true);
    else if (mouseActive.current) {
      // The context menu also holds a native interaction, without a pointer gesture.
      interaction("end");
      interaction("leave");
    }
    setHovered(false);
    setMenuOpen(false);
  }, [finishGesture, interaction]);

  useEffect(() => {
    const move = (event: MouseEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      // Electron forwards mousemove even while the transparent window yields
      // clicks. Recover a release lost during a window/display transition.
      if (gesture.current && (event.buttons & 1) === 0) finishGesture(undefined, true);
      if (
        mouseActive.current &&
        !gesture.current &&
        !menuOpen &&
        !hitsInteractiveContent(event.clientX, event.clientY)
      ) {
        setHovered(false);
        interaction("leave");
      }
    };
    const hidden = () => {
      if (document.hidden) resetInteraction();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("blur", resetInteraction);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("blur", resetInteraction);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [finishGesture, interaction, menuOpen, resetInteraction]);
  useEffect(() => {
    if (!visible) resetInteraction();
  }, [visible, resetInteraction]);
  useEffect(() => () => resetInteraction(), [resetInteraction]);

  const bodyProps: React.ButtonHTMLAttributes<HTMLButtonElement> = {
    onPointerEnter: () => {
      setHovered(true);
      lastHoverAt.current = performance.now();
      interaction("hover");
    },
    onPointerLeave: () => {
      setHovered(false);
      if (!gesture.current && !menuOpen) interaction("leave");
    },
    onFocus: () => {
      setHovered(true);
      interaction("hover");
    },
    onBlur: () => {
      setHovered(false);
      if (!gesture.current && !menuOpen) interaction("leave");
    },
    onPointerDown: (event) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      if (event.button !== 0 || !state) return;
      event.preventDefault();
      const origin = state.windowOrigin ?? { x: 0, y: 0 };
      // Capture the visible position even if a follow transition is still in flight.
      const bounds = event.currentTarget.getBoundingClientRect();
      gesture.current = {
        pointerId: event.pointerId,
        target: event.currentTarget,
        startX: event.screenX,
        startY: event.screenY,
        lastX: event.screenX,
        origin: { x: origin.x + bounds.left, y: origin.y + bounds.top },
        dragged: false,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragPosition({ x: bounds.left, y: bounds.top });
      setHeld(true);
      setMenuOpen(false);
      interaction("begin");
    },
    onPointerMove: (event) => {
      const current = gesture.current;
      if (!current) {
        if (hoverNeedsRefresh.current || performance.now() - lastHoverAt.current > 160) {
          lastHoverAt.current = performance.now();
          hoverNeedsRefresh.current = false;
          setHovered(true);
          interaction("hover");
        }
        return;
      }
      if (current.pointerId !== event.pointerId || !state) return;
      if ((event.buttons & 1) === 0) {
        finishGesture(event, true);
        return;
      }
      const dx = event.screenX - current.startX;
      const dy = event.screenY - current.startY;
      if (!current.dragged && Math.hypot(dx, dy) < 4) return;
      current.dragged = true;
      setMoving(event.screenX < current.lastX ? "left" : "right");
      current.lastX = event.screenX;
      const globalPosition = { x: current.origin.x + dx, y: current.origin.y + dy };
      const origin = state.windowOrigin ?? { x: 0, y: 0 };
      setDragPosition({ x: globalPosition.x - origin.x, y: globalPosition.y - origin.y });
      window.mimiCompanion.move(globalPosition);
    },
    onPointerUp: (event) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      finishGesture(event, false);
    },
    onPointerCancel: (event) => finishGesture(event, true),
    onLostPointerCapture: (event) => finishGesture(event, true),
    onClick: (event) => {
      if (event.detail === 0) {
        interaction("begin");
        openChat();
        interaction("end");
      }
    },
    onContextMenu: (event) => {
      event.preventDefault();
      setMenuOpen(true);
      interaction("begin");
    },
  };

  return {
    hovered,
    held,
    menuOpen,
    moving,
    dragPosition,
    body,
    menu,
    bodyProps,
    interaction,
    closeMenu,
  };
}
