import type { FeedbackBody, FeedbackView } from "@focal-review/server/api";
import { useState } from "react";

type Entry = FeedbackView[string];

/** Votes on whether the hunk's tier is right, with everyone's counts; a wrong-tier vote needs the correct tier. `save` rejects on failure. */
export function Feedback({
  fingerprint,
  entry,
  save,
}: {
  fingerprint: string;
  entry: Entry;
  save: (b: FeedbackBody) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [tier, setTier] = useState<1 | 2 | 3 | null>(entry.mine.correctTier);
  const [note, setNote] = useState(entry.mine.note ?? "");
  const [unsaved, setUnsaved] = useState(false);

  const send = async (b: FeedbackBody) => {
    try {
      await save(b);
      setUnsaved(false);
      setOpen(false);
    } catch {
      setUnsaved(true);
    }
  };

  return (
    <div className="feedback">
      <span className="muted">Is this tier right?</span>
      <button
        type="button"
        aria-pressed={entry.mine.vote === "up"}
        title="The tier is right"
        onClick={() => void send({ kind: "vote", fingerprint, vote: "up" })}
      >
        👍 Right tier {entry.up}
      </button>
      <button
        type="button"
        aria-pressed={entry.mine.vote === "down"}
        title="The tier is wrong: pick the correct one"
        onClick={() => setOpen((o) => !o)}
      >
        👎 Wrong tier {entry.down}
      </button>
      {unsaved && <span className="t1">Not saved</span>}
      {open && (
        <form
          className="down-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (tier !== null)
              void send({ kind: "vote", fingerprint, vote: "down", correctTier: tier, ...(note ? { note } : {}) });
          }}
        >
          <fieldset>
            <legend>Correct tier</legend>
            {([1, 2, 3] as const).map((t) => (
              <label key={t}>
                <input
                  type="radio"
                  name={`tier-${fingerprint}`}
                  checked={tier === t}
                  onChange={() => setTier(t)}
                  aria-label={`Tier ${t}`}
                />{" "}
                {t}
              </label>
            ))}
          </fieldset>
          <textarea
            aria-label="Note"
            maxLength={2000}
            placeholder="Note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button type="submit" disabled={tier === null}>
            Save
          </button>
        </form>
      )}
    </div>
  );
}
