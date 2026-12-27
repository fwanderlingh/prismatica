"use client";

import { AlertTriangle, Check, X } from "lucide-react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FeedbackMessage } from "@/lib/feedback";

type Notification = FeedbackMessage & { id: number; group?: string };
type Notify = (feedback: FeedbackMessage, group?: string) => void;

export const NotificationContext = createContext<{ notify: Notify }>({ notify: () => {} });
export const useNotifications = () => useContext(NotificationContext);

// The stack is the only subscriber. Expiring a card should not re-render the review workspace.
export function createNotificationQueue() {
  let items: Notification[] = [];
  let sequence = 0;
  const listeners = new Set<() => void>();

  function publish(next: Notification[]) {
    items = next;
    listeners.forEach(listener => listener());
  }

  const notify: Notify = ({ status, message }, group) => {
    if (!message.trim()) return;
    publish([
      ...items.filter(item => group ? item.group !== group : item.message !== message || item.status !== status),
      { status, message, group, id: ++sequence }
    ]);
  };

  return {
    notify,
    dismiss: (id: number) => publish(items.filter(item => item.id !== id)),
    getSnapshot: () => items,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };
}

type StackProps = {
  queue: ReturnType<typeof createNotificationQueue>;
  durationSeconds: number;
  suspended: boolean;
};

export function FeedbackNotice({ feedback }: { feedback: FeedbackMessage | null }) {
  if (!feedback) return null;

  const tone = {
    pending: "muted",
    success: "ok",
    warning: "warning",
    error: "blocked"
  }[feedback.status];

  return (
    <div className={`validationItem ${tone}`} role={feedback.status === "error" ? "alert" : "status"} aria-atomic="true">
      {feedback.status === "pending" ? (
        <span className="inlineSpinner" aria-hidden="true" />
      ) : feedback.status === "success" ? (
        <Check size={17} aria-hidden="true" />
      ) : (
        <AlertTriangle size={17} aria-hidden="true" />
      )}
      <span>{feedback.message}</span>
    </div>
  );
}

function NotificationCard({ item, dismiss, durationSeconds, paused, visible }: {
  dismiss: (id: number) => void;
  durationSeconds: number;
  visible: boolean;
  item: Notification;
  paused: boolean;
}) {
  const remaining = useRef(durationSeconds * 1000);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const hold = paused || (visible && (hovered || focused));
  useEffect(() => {
    if (!durationSeconds || item.status === "pending" || hold) return;
    const started = performance.now();
    const timer = window.setTimeout(() => dismiss(item.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - started));
    };
  }, [item, dismiss, durationSeconds, hold]);

  // Timed cards keep expiring while newer messages occupy the three visible slots.
  if (!visible) return null;

  return (
    <div
      className="notificationCard"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <FeedbackNotice feedback={item} />
      <button type="button" className="notificationDismiss" aria-label="Dismiss notification" onClick={() => dismiss(item.id)}>
        <X size={17} aria-hidden="true" />
      </button>
    </div>
  );
}

export function NotificationStack({ queue, durationSeconds, suspended }: StackProps) {
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const stackRef = useRef<HTMLElement>(null);
  const visible = items.length > 0 && !suspended;
  const [hidden, setHidden] = useState(false);

  // Mobile keyboards can shrink the visible area without resizing the layout viewport.
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const stack = stackRef.current;
    if (!viewport || !stack) return;
    const position = () => {
      const covered = window.innerHeight - viewport.height - viewport.offsetTop;
      stack.style.setProperty("--keyboard-inset", `${Math.max(0, covered)}px`);
    };
    position();
    viewport.addEventListener("resize", position);
    viewport.addEventListener("scroll", position);
    return () => {
      viewport.removeEventListener("resize", position);
      viewport.removeEventListener("scroll", position);
    };
  }, [visible]);

  useEffect(() => {
    const onVisibilityChange = () => setHidden(document.hidden);
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  if (!visible) return null;
  return (
    <section ref={stackRef} className="notificationStack" aria-label="Notifications">
      {items.map((item, index) => (
        <NotificationCard
          key={`${item.id}:${durationSeconds}`}
          item={item}
          visible={index >= items.length - 3}
          dismiss={queue.dismiss}
          durationSeconds={durationSeconds}
          paused={hidden}
        />
      ))}
    </section>
  );
}
