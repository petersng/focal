import { localStore } from "./storage.js";

/** Kinds of note shown inline on hunks, each with its own show/hide switch. */
export const INLINE_KINDS = ["review", "explain", "github"] as const;
export type InlineKind = (typeof INLINE_KINDS)[number];
/** Which kinds of inline note are shown. */
export type InlineShown = Record<InlineKind, boolean>;

const LABELS: Record<InlineKind, string> = {
  review: "AI review",
  explain: "Explanations",
  github: "GitHub comments",
};
const key = (kind: InlineKind) => `focal.show.${kind}`;

/** The remembered switches: every kind shows unless the user turned it off. */
export const loadShown = (): InlineShown =>
  Object.fromEntries(INLINE_KINDS.map((k) => [k, localStore.get(key(k)) !== "off"])) as InlineShown;

/** Remembers one switch. */
export const saveShown = (kind: InlineKind, on: boolean): void => localStore.set(key(kind), on ? "on" : "off");

/**
 * Show/hide switches for inline notes, one per kind present on the PR.
 * @param present Kinds the PR has at least one note of; the others get no switch.
 */
export function InlineToggles({
  shown,
  present,
  onChange,
}: {
  shown: InlineShown;
  present: ReadonlySet<InlineKind>;
  onChange: (kind: InlineKind, on: boolean) => void;
}) {
  const kinds = INLINE_KINDS.filter((k) => present.has(k));
  if (!kinds.length) return null;
  return (
    <span className="inline-toggles" role="group" aria-label="Show inline notes">
      Show:
      {kinds.map((k) => (
        <label key={k}>
          <input type="checkbox" checked={shown[k]} onChange={(e) => onChange(k, e.target.checked)} /> {LABELS[k]}
        </label>
      ))}
    </span>
  );
}
