import { useEffect, useState } from "react";

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/**
 * `j`/`k` move focus between cards (by element id), `x` calls onToggle for the focused card (onToggle ignores
 * cards that are not ready) and `o` calls onFold for it.
 */
export function useCardKeys(ids: string[], onToggle: (id: string) => void, onFold?: (id: string) => void) {
  const [focused, setFocused] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !ids.length) return;
      const i = focused === null ? -1 : ids.indexOf(focused);
      if (e.key === "j" || e.key === "k") {
        const next = ids[e.key === "j" ? Math.min(i + 1, ids.length - 1) : Math.max(i - 1, 0)]!;
        setFocused(next);
        document.getElementById(next)?.scrollIntoView?.({ block: "nearest" });
      } else if (e.key === "x" && focused) {
        onToggle(focused);
      } else if (e.key === "o" && focused) {
        onFold?.(focused);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ids, focused, onToggle, onFold]);
  return { focused, setFocused };
}
