import { StrictMode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { PrView } from "../src/PrView.js";
import { json, mockFetch } from "./fetch.js";

const P = "/api/repos/acme/app/pulls/1";
const pull = {
  number: 1,
  title: "Payout fix",
  author: "alice",
  draft: false,
  updatedAt: "2026-10-16T00:00:00Z",
  headSha: "abcdef1234567",
  baseSha: "b",
  url: "https://github.com/acme/app/pull/1",
  state: "open",
  merged: false,
};
const hunk = (fingerprint: string, tier: 1 | 2 | 3, over: Record<string, unknown> = {}) => ({
  fingerprint,
  file: "src/a.ts",
  startLine: 5,
  endLine: 5,
  symbol: "pay",
  parser: "tree-sitter",
  tier,
  reasons: [{ source: "rule", detail: `path matches (tier ${tier})` }],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
  ...over,
});
const view = (status: string, hunks: unknown[] | null, over: Record<string, unknown> = {}) => ({
  pull,
  policy: { ok: true, hash: "0123456789abcdef", error: null },
  classification: {
    id: 7,
    status,
    stale: false,
    counts: null,
    error: null,
    headSha: pull.headSha,
    policyHash: "0123456789abcdef",
    coreVersion: "0.1.0",
    result: hunks && {
      schemaVersion: 1,
      coreVersion: "0.1.0",
      policyHash: "p",
      headSha: pull.headSha,
      degraded: [],
      summary: "Moves payouts",
      hunks,
    },
    finishedAt: null,
    ...over,
  },
});
const DIFF =
  "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -5,5 +5,5 @@\n-old\n+new\n l6\n l7\n l8\n l9\n";
const empty = { mine: { vote: null, correctTier: null, note: null, reviewed: false }, up: 0, down: 0 };

const renderAt = () =>
  render(
    <MemoryRouter initialEntries={["/acme/app/pull/1"]}>
      <Routes>
        <Route path="/:owner/:repo/pull/:n" element={<PrView pollMs={10} />} />
      </Routes>
    </MemoryRouter>,
  );

const doneRoutes = (hunks: unknown[], extra: Record<string, () => Response> = {}) => ({
  [`GET ${P}`]: () => json(view("done", hunks)),
  [`GET ${P}/diff`]: () => new Response(DIFF),
  [`GET ${P}/comments`]: () => json([]),
  "GET /api/classifications/7/feedback": () =>
    json(Object.fromEntries((hunks as Array<{ fingerprint: string }>).map((h) => [h.fingerprint, empty]))),
  ...extra,
});

describe("PrView", () => {
  it("queues a classification on first open and polls until done, tier 1 first", async () => {
    let polls = 0;
    const { calls } = mockFetch({
      [`GET ${P}`]: () =>
        json(
          polls++ === 0
            ? { ...view("queued", null), classification: null }
            : polls < 3
              ? view("running", null)
              : view("done", [hunk("b", 3), hunk("a", 1)]),
        ),
      [`POST ${P}/classify`]: () => json(view("queued", null).classification, 202),
      [`GET ${P}/diff`]: () => new Response(DIFF),
      "GET /api/classifications/7/feedback": () => json({ a: empty, b: empty }),
    });
    renderAt();
    expect(await screen.findByText("Tier 1")).toBeInTheDocument();
    expect(calls.find((c) => c.key === `POST ${P}/classify`)!.body).toEqual({});
    const sections = screen.getAllByRole("region");
    expect(sections[0]).toHaveTextContent("Tier 1");
    expect(screen.getByText("Tier 3 (1)").closest("details")).not.toHaveAttribute("open");
    expect((await screen.findAllByText("new")).length).toBeGreaterThan(0);
  });

  it("offers Classify when the automatic classification is rejected", async () => {
    const { calls } = mockFetch({
      [`GET ${P}`]: () => json({ ...view("queued", null), classification: null }),
      [`POST ${P}/classify`]: () => json({ error: "Too many active jobs" }, 429),
    });
    renderAt();
    expect(await screen.findByText("Too many active jobs")).toBeInTheDocument();
    expect(screen.getByText(/Not classified/)).toBeInTheDocument();
    expect(screen.queryByText(/Classifying/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Classify" }));
    expect(calls.filter((c) => c.key === `POST ${P}/classify`)).toHaveLength(2);
    expect(calls.filter((c) => c.key === `POST ${P}/classify`).at(-1)!.body).toEqual({});
  });

  it("encodes owner, repo and number in API paths", async () => {
    const enc = "/api/repos/a%2Fb/app/pulls/1";
    const { calls } = mockFetch({ [`GET ${enc}`]: () => json(view("failed", null)) });
    render(
      <MemoryRouter initialEntries={["/a%2Fb/app/pull/1"]}>
        <Routes>
          <Route path="/:owner/:repo/pull/:n" element={<PrView pollMs={10} />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Retry");
    expect(calls[0]!.key).toBe(`GET ${enc}`);
  });

  it("shows a failed job with Retry, which re-runs", async () => {
    const { calls } = mockFetch({
      [`GET ${P}`]: () => json(view("failed", null, { error: "Invalid .focal.yml: version" })),
      [`POST ${P}/classify`]: () => json(view("queued", null).classification, 202),
    });
    renderAt();
    expect(await screen.findByText("Invalid .focal.yml: version")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(calls.find((c) => c.key === `POST ${P}/classify`)!.body).toEqual({ rerun: true });
  });

  it("says when there is nothing to classify", async () => {
    mockFetch(doneRoutes([]));
    renderAt();
    expect(await screen.findByText("No changes to classify.")).toBeInTheDocument();
  });

  it("shows the low-tier banner when there is no T1 or T2", async () => {
    mockFetch(doneRoutes([hunk("a", 3)]));
    renderAt();
    expect(await screen.findByText("Low tier only")).toBeInTheDocument();
  });

  it("lists the riskiest hunk first and shows its score", async () => {
    mockFetch(
      doneRoutes([
        hunk("calm", 1, { file: "src/a.ts" }),
        hunk("risky", 1, {
          file: "src/z.ts",
          agentComments: [{ line: null, severity: "concern", body: "Unchecked payout", ranges: [] }],
        }),
      ]),
    );
    renderAt();
    const tier1 = await screen.findByRole("region", { name: "Tier 1" });
    await waitFor(() => expect(tier1.querySelectorAll("article")).toHaveLength(2));
    const cards = [...tier1.querySelectorAll("article")];
    expect(cards.map((c) => c.id)).toEqual(["hunk-risky", "hunk-calm"]);
    expect(screen.getByLabelText("Risk 65 of 100")).toHaveTextContent("65");
  });

  it("folds a card to its header and why line, by button, by o, and all at once", async () => {
    mockFetch(doneRoutes([hunk("a", 1), hunk("b", 1, { file: "src/b.ts" })]));
    renderAt();
    const fold = await screen.findByRole("button", { name: "Fold src/a.ts:5-5" });
    const bodies = () => document.querySelectorAll(".card .feedback").length;
    await waitFor(() => expect(bodies()).toBe(2));
    await userEvent.click(fold);
    expect(screen.getByRole("button", { name: "Expand src/a.ts:5-5" })).toHaveAttribute("aria-expanded", "false");
    expect(bodies()).toBe(1);
    expect(screen.getAllByText("path matches (tier 1)")).toHaveLength(2);
    expect(screen.getAllByLabelText("Risk 50 of 100")).toHaveLength(2);

    await userEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(bodies()).toBe(2);
    await userEvent.keyboard("jo");
    expect(bodies()).toBe(1);
    await userEvent.click(screen.getByRole("button", { name: "Fold all" }));
    expect(bodies()).toBe(0);
  });

  it("leads with why a hunk needs review and tucks the scoring away", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          reasons: [
            { source: "rule", detail: "File is in a tier 1 area" },
            { source: "llm", detail: "A mistake here could pay the wrong wallet." },
          ],
          agentComments: [{ line: null, severity: "concern", body: "No cap on payouts", ranges: [] }],
        }),
      ]),
    );
    renderAt();
    const why = await screen.findByText("A mistake here could pay the wrong wallet.");
    expect(why.closest("p")).toHaveTextContent("Why review:");
    expect(screen.getByText("Problem")).toBeInTheDocument();
    expect(screen.getByText("How it was scored (1)")).toBeInTheDocument();
    expect(screen.getByText("File is in a tier 1 area").closest("details")).not.toHaveAttribute("open");
  });

  it("lists the lines each AI note covers, linked to GitHub", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          agentComments: [
            {
              line: null,
              severity: "warning",
              body: "Check both paths",
              ranges: [
                { start: 5, end: 7 },
                { start: 9, end: 9 },
              ],
            },
            { line: 12, severity: "concern", body: "Stored before ranges", ranges: [] },
          ],
        }),
      ]),
    );
    renderAt();
    const note = (await screen.findByText(/Check both paths/)).closest("li")!;
    expect(note).toHaveTextContent("Worth checking Lines 5-7, 9 Check both paths");
    const links = [...note.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual([
      "https://github.com/acme/app/blob/abcdef1234567/src/a.ts#L5-L7",
      "https://github.com/acme/app/blob/abcdef1234567/src/a.ts#L9-L9",
    ]);
    expect(screen.getByText(/Stored before ranges/).closest("li")).toHaveTextContent("Problem Line 12");
  });

  it("explains code under the last line it covers, and lets the user hide explanations", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          explanations: [
            { line: 5, body: "Swaps in the new payout call", ranges: [{ start: 5, end: 6 }] },
            { line: 20, body: "Outside the shown diff", ranges: [{ start: 20, end: 20 }] },
          ],
        }),
      ]),
    );
    renderAt();
    const placed = (await screen.findByText(/Swaps in the new payout call/)).closest("tr")!;
    expect(placed).toHaveClass("explain-note");
    expect(placed).toHaveTextContent("Explains Lines 5-6 Swaps in the new payout call");
    expect(placed.previousElementSibling).toHaveTextContent("l6");
    expect(screen.getByText(/Outside the shown diff/).closest("li")).toHaveTextContent("Explains Line 20");

    await userEvent.click(screen.getByRole("checkbox", { name: "Explanations" }));
    expect(screen.queryByText(/Swaps in the new payout call/)).toBeNull();
    expect(screen.queryByText(/Outside the shown diff/)).toBeNull();
    expect(localStorage.getItem("focal.show.explain")).toBe("off");
  });

  it("highlights the lines an AI note covers while it is hovered", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          endLine: 9,
          agentComments: [
            { line: null, severity: "warning", body: "Outside the table", ranges: [{ start: 7, end: 8 }] },
          ],
          explanations: [{ line: 5, body: "Swaps the call", ranges: [{ start: 5, end: 6 }] }],
        }),
      ]),
    );
    renderAt();
    const lit = () =>
      [...document.querySelectorAll<HTMLTableRowElement>("tr.lit")].map((tr) => tr.cells[1]!.textContent);

    const explanation = (await screen.findByText(/Swaps the call/)).closest("tr")!;
    await userEvent.hover(explanation);
    expect(lit()).toEqual(["5", "6"]);
    await userEvent.unhover(explanation);
    expect(lit()).toEqual([]);

    await userEvent.hover(screen.getByText(/Outside the table/).closest("li")!);
    expect(lit()).toEqual(["7", "8"]);
  });

  it("only offers switches for the kinds of note the PR has", async () => {
    mockFetch(doneRoutes([hunk("a", 1)]));
    renderAt();
    await screen.findByText("Fold all");
    expect(screen.queryByRole("group", { name: "Show inline notes" })).toBeNull();
  });

  it("hides AI review notes, in the diff and on the card, and remembers it", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          agentComments: [
            { line: 6, severity: "concern", body: "In the diff", ranges: [{ start: 6, end: 6 }] },
            { line: null, severity: "warning", body: "On the card", ranges: [] },
          ],
        }),
      ]),
    );
    renderAt();
    await screen.findByText(/In the diff/);
    expect(screen.queryByRole("checkbox", { name: "GitHub comments" })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "AI review" }));
    expect(screen.queryByText(/In the diff/)).toBeNull();
    expect(screen.queryByText(/On the card/)).toBeNull();
    expect(localStorage.getItem("focal.show.review")).toBe("off");
  });

  it("starts with GitHub comments hidden when turned off before, keeping their count", async () => {
    localStorage.setItem("focal.show.github", "off");
    const comment = {
      id: 1,
      path: "src/a.ts",
      line: 5,
      side: "RIGHT",
      author: "bob",
      body: "Hidden comment",
      url: "https://github.com/acme/app/pull/1#discussion_r1",
      createdAt: "2026-10-16T00:00:01Z",
      inReplyTo: null,
    };
    mockFetch(doneRoutes([hunk("a", 1)], { [`GET ${P}/comments`]: () => json([comment]) }));
    renderAt();
    const toggle = await screen.findByRole("checkbox", { name: "GitHub comments" });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByText("Hidden comment")).toBeNull();
    expect(screen.getByTitle("GitHub review comments on these lines")).toHaveTextContent("1");
    await userEvent.click(toggle);
    expect(screen.getByText("Hidden comment")).toBeInTheDocument();
  });

  it("shows GitHub review comments on their lines, replies after the first comment", async () => {
    const gh = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      path: "src/a.ts",
      line: 5,
      side: "RIGHT",
      author: "bob",
      body: `comment ${id}`,
      url: `https://github.com/acme/app/pull/1#discussion_r${id}`,
      createdAt: `2026-10-16T00:00:0${id}Z`,
      inReplyTo: null,
      ...over,
    });
    mockFetch(
      doneRoutes([hunk("a", 1)], {
        [`GET ${P}/comments`]: () =>
          json([
            gh(1),
            gh(3, { side: "LEFT", body: "on old line" }),
            gh(2, { inReplyTo: 1, author: "carol" }),
            gh(4, { path: "src/other.ts" }),
            gh(5, { line: null }),
            gh(6, { line: 7, body: "on a context row past the hunk" }),
          ]),
      }),
    );
    renderAt();
    await screen.findByText("comment 1");
    const shown = [...document.querySelectorAll(".gh-body")].map((e) => e.textContent);
    expect(shown).toEqual(["on old line", "comment 1", "comment 2"]);
    expect(screen.getByText("comment 2").closest("tr")).toHaveClass("reply");
    expect(screen.getByTitle("GitHub review comments on these lines")).toHaveTextContent("3");
  });

  it("notes quietly when GitHub comments fail to load", async () => {
    mockFetch(doneRoutes([hunk("a", 1)], { [`GET ${P}/comments`]: () => json({ error: "Boom" }, 500) }));
    renderAt();
    expect(await screen.findByText("GitHub review comments could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tracks reviewed progress for tier 1", async () => {
    mockFetch(
      doneRoutes([hunk("a", 1), hunk("b", 1)], {
        "POST /api/classifications/7/feedback": () =>
          json({ a: { ...empty, mine: { ...empty.mine, reviewed: true } }, b: empty }),
      }),
    );
    renderAt();
    expect(await screen.findByText("Reviewed 0/2")).toBeInTheDocument();
    await userEvent.click((await screen.findAllByLabelText("Mark reviewed"))[0]!);
    expect(await screen.findByText("Reviewed 1/2")).toBeInTheDocument();
  });

  it("folds a card when marked reviewed and opens it when unmarked", async () => {
    let reviewed = false;
    mockFetch(
      doneRoutes([hunk("a", 1)], {
        "POST /api/classifications/7/feedback": () => {
          reviewed = !reviewed;
          return json({ a: { ...empty, mine: { ...empty.mine, reviewed } } });
        },
      }),
    );
    renderAt();
    const box = await screen.findByLabelText("Mark reviewed");
    await userEvent.click(box);
    expect(await screen.findByRole("button", { name: "Expand src/a.ts:5-5" })).toBeInTheDocument();
    await userEvent.click(box);
    expect(await screen.findByRole("button", { name: "Fold src/a.ts:5-5" })).toBeInTheDocument();
  });

  it("starts cards already marked reviewed folded", async () => {
    mockFetch(
      doneRoutes([hunk("a", 1), hunk("b", 1, { file: "src/b.ts" })], {
        "GET /api/classifications/7/feedback": () =>
          json({ a: { ...empty, mine: { ...empty.mine, reviewed: true } }, b: empty }),
      }),
    );
    renderAt();
    expect(await screen.findByRole("button", { name: "Expand src/a.ts:5-5" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fold src/b.ts:5-5" })).toBeInTheDocument();
  });

  it("requires a tier for a wrong-tier vote and keeps a failed save visibly unsaved", async () => {
    mockFetch(
      doneRoutes([hunk("a", 1)], {
        "POST /api/classifications/7/feedback": () => json({ error: "Internal error" }, 500),
      }),
    );
    renderAt();
    await userEvent.click(await screen.findByRole("button", { name: /wrong tier/i }));
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByLabelText("Tier 3"));
    await userEvent.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("Internal error");
    expect(screen.getByText("Not saved")).toBeInTheDocument();
  });

  it("renders LLM and repo text as text", async () => {
    mockFetch(
      doneRoutes([
        hunk("a", 1, {
          file: "<b>x</b>.ts",
          agentComments: [{ line: null, severity: "concern", body: "<img src=x onerror=alert(1)>", ranges: [] }],
        }),
      ]),
    );
    renderAt();
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(document.querySelector("img[src=x]")).toBeNull();
    expect(document.querySelector("b")).toBeNull();
  });

  it("shows a stale result with Re-run for the new head", async () => {
    const { calls } = mockFetch({
      ...doneRoutes([hunk("a", 1)]),
      [`GET ${P}`]: () => json(view("done", [hunk("a", 1)], { stale: true })),
      [`POST ${P}/classify`]: () => json(view("queued", null).classification, 202),
    });
    renderAt();
    expect(await screen.findByText(/older version of this PR/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Re-run" }));
    expect(calls.find((c) => c.key === `POST ${P}/classify`)!.body).toEqual({ rerun: false });
  });

  it("moves between cards with j/k and toggles reviewed with x", async () => {
    const { calls } = mockFetch(
      doneRoutes([hunk("a", 1), hunk("b", 1)], {
        "POST /api/classifications/7/feedback": () =>
          json({ a: { ...empty, mine: { ...empty.mine, reviewed: true } }, b: empty }),
      }),
    );
    renderAt();
    await screen.findByText("Reviewed 0/2");
    await userEvent.keyboard("j");
    await userEvent.keyboard("x");
    expect(calls.find((c) => c.key === "POST /api/classifications/7/feedback")!.body).toEqual({
      kind: "reviewed",
      fingerprint: "a",
      reviewed: true,
    });
  });

  it("reports an invalid policy", async () => {
    mockFetch({
      ...doneRoutes([hunk("a", 1)]),
      [`GET ${P}`]: () =>
        json({ ...view("done", [hunk("a", 1)]), policy: { ok: false, hash: "invalid-1", error: "version must be 1" } }),
    });
    renderAt();
    expect(await screen.findByText(/Invalid \.focal\.yml on the base branch: version must be 1/)).toBeInTheDocument();
  });
});

describe("PrView feedback load", () => {
  it("shows a banner when feedback fails to load", async () => {
    mockFetch(
      doneRoutes([hunk("a", 1)], { "GET /api/classifications/7/feedback": () => json({ error: "Boom" }, 500) }),
    );
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load feedback: Boom");
  });

  it("retries the feedback load from the banner", async () => {
    let loads = 0;
    mockFetch(
      doneRoutes([hunk("a", 1)], {
        "GET /api/classifications/7/feedback": () =>
          loads++ === 0 ? json({ error: "Boom" }, 500) : json({ a: empty }),
      }),
    );
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load feedback: Boom");
    expect(screen.queryByLabelText("Mark reviewed")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Mark reviewed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("labels a deleted-file hunk without a file link", async () => {
    mockFetch(doneRoutes([hunk("a", 1, { startLine: 0, endLine: 0 })]));
    renderAt();
    expect(await screen.findByText("src/a.ts (deleted)")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /src\/a\.ts/ })).toBeNull();
  });
});

describe("PrView in StrictMode", () => {
  it("queues exactly one classification on first open", async () => {
    const { calls } = mockFetch({
      [`GET ${P}`]: () => json({ ...view("queued", null), classification: null }),
      [`POST ${P}/classify`]: () => json(view("queued", null).classification, 202),
    });
    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/acme/app/pull/1"]}>
          <Routes>
            <Route path="/:owner/:repo/pull/:n" element={<PrView pollMs={1000} />} />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    );
    await screen.findByText(/Classifying/);
    expect(calls.filter((c) => c.key === `POST ${P}/classify`)).toHaveLength(1);
  });
});

describe("PrView stale classification", () => {
  it("does not map hunks onto the live diff", async () => {
    const { calls } = mockFetch({
      ...doneRoutes([hunk("a", 1)]),
      [`GET ${P}`]: () => json(view("done", [hunk("a", 1)], { stale: true })),
    });
    renderAt();
    expect(await screen.findByText(/older version of this PR/)).toBeInTheDocument();
    expect(await screen.findByText("The diff changed since this was classified.")).toBeInTheDocument();
    expect(await screen.findByText("Reviewed 0/1")).toBeInTheDocument();
    expect(screen.queryByText("new")).not.toBeInTheDocument();
    expect(calls.some((c) => c.key === `GET ${P}/diff`)).toBe(false);
  });
});

describe("PrView feedback saves", () => {
  it("sends saves one at a time so the last response wins", async () => {
    const releases: Array<() => void> = [];
    const posts: unknown[] = [];
    const both = (a: boolean, b: boolean) => ({
      a: { ...empty, mine: { ...empty.mine, reviewed: a } },
      b: { ...empty, mine: { ...empty.mine, reviewed: b } },
    });
    mockFetch(
      doneRoutes([hunk("a", 1), hunk("b", 1)], {
        "POST /api/classifications/7/feedback": (init?: RequestInit) => {
          const body = JSON.parse(init!.body as string) as { fingerprint: string };
          posts.push(body.fingerprint);
          return new Promise<Response>((resolve) =>
            releases.push(() => resolve(json(body.fingerprint === "a" ? both(true, false) : both(true, true)))),
          ) as unknown as Response;
        },
      }),
    );
    renderAt();
    const [first, second] = await screen.findAllByLabelText("Mark reviewed");
    await userEvent.click(first!);
    await userEvent.click(second!);
    await waitFor(() => expect(posts).toEqual(["a"]));
    releases[0]!();
    await waitFor(() => expect(posts).toEqual(["a", "b"]));
    releases[1]!();
    expect(await screen.findByText("Reviewed 2/2")).toBeInTheDocument();
  });

  it("ignores x until feedback has loaded", async () => {
    const { calls } = mockFetch(
      doneRoutes([hunk("a", 1)], {
        "GET /api/classifications/7/feedback": () => new Promise<Response>(() => {}) as never,
      }),
    );
    renderAt();
    await screen.findByText(/Reviewed 0\/1/);
    await userEvent.keyboard("jx");
    expect(calls.some((c) => c.key.startsWith("POST /api/classifications"))).toBe(false);
    expect(document.querySelector("[aria-current]")).not.toBeNull();
  });
});

describe("PrView refresh errors", () => {
  it("keeps polling when the queue POST worked but the refresh failed, then clears the error", async () => {
    let gets = 0;
    mockFetch({
      [`GET ${P}`]: () => {
        gets++;
        if (gets === 1) return json({ ...view("queued", null), classification: null });
        if (gets === 2) return json({ error: "Down" }, 500);
        return json(view("failed", null, { error: "nope" }));
      },
      [`POST ${P}/classify`]: () => json(view("queued", null).classification, 202),
    });
    renderAt();
    expect(await screen.findByText("nope")).toBeInTheDocument();
    expect(screen.queryByText(/Could not queue/)).not.toBeInTheDocument();
    expect(screen.queryByText("Down")).not.toBeInTheDocument();
  });

  it("stops polling after repeated failures and offers Retry", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let gets = 0;
    mockFetch({
      [`GET ${P}`]: () => {
        gets++;
        return gets === 1 ? json(view("running", null)) : json({ error: "Down" }, 500);
      },
    });
    renderAt();
    await screen.findByText(/Classifying/);
    // One poll at a time, so no response is superseded and every failure counts.
    for (let poll = 2; poll <= 6; poll++) {
      await vi.advanceTimersByTimeAsync(10);
      await waitFor(() => expect(gets).toBe(poll));
      await act(() => Promise.resolve());
    }
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(gets).toBe(6);
    await vi.advanceTimersByTimeAsync(1000);
    expect(gets).toBe(6);
  });

  it("ignores a slow older poll response that arrives after a newer one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const pending: Array<(r: Response) => void> = [];
    let gets = 0;
    mockFetch({
      [`GET ${P}`]: () => {
        if (++gets === 1) return json(view("running", null));
        return new Promise<Response>((resolve) => pending.push(resolve));
      },
    });
    renderAt();
    await screen.findByText(/Classifying/);
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(pending).toHaveLength(2);
    pending[1]!(json(view("failed", null, { error: "newer" })));
    expect(await screen.findByText("newer")).toBeInTheDocument();
    pending[0]!(json(view("running", null)));
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByText("newer")).toBeInTheDocument();
  });

  it("offers Retry when the first load fails, then loads and auto-queues", async () => {
    let gets = 0;
    const { calls } = mockFetch({
      [`GET ${P}`]: () =>
        ++gets === 1 ? json({ error: "Down" }, 502) : json({ ...view("queued", null), classification: null }),
      [`POST ${P}/classify`]: () => json(view("queued", null).classification),
    });
    renderAt();
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByText("Payout fix");
    await waitFor(() => expect(calls.some((c) => c.key === `POST ${P}/classify`)).toBe(true));
  });
});

describe("PrView route params", () => {
  it("resets and auto-queues when navigating to another pull request", async () => {
    const q = (n: number) => `/api/repos/acme/app/pulls/${n}`;
    const { calls } = mockFetch({
      "GET /api/me": () => json({ login: "alice", avatarUrl: "https://x/a.png" }),
      [`GET ${q(1)}`]: () => json({ ...view("queued", null), classification: null }),
      [`GET ${q(2)}`]: () => json({ ...view("queued", null), classification: null }),
      [`POST ${q(1)}/classify`]: () => json(view("queued", null).classification, 202),
      [`POST ${q(2)}/classify`]: () => json(view("queued", null).classification, 202),
    });
    render(
      <MemoryRouter initialEntries={["/acme/app/pull/1"]}>
        <Link to="/acme/app/pull/2">next</Link>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => expect(calls.some((c) => c.key === `POST ${q(1)}/classify`)).toBe(true));
    await userEvent.click(screen.getByText("next"));
    await waitFor(() => expect(calls.some((c) => c.key === `POST ${q(2)}/classify`)).toBe(true));
    expect(calls.filter((c) => c.key === "GET /api/me")).toHaveLength(1);
  });
});
