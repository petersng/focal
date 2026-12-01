import { describe, expect, it } from "vitest";
import { filterRows, loadSelection, prPath, saveSelection, sortRows, type InboxRow } from "../src/inbox-model.js";

const row = (over: Partial<InboxRow>): InboxRow => ({
  repo: "acme/app",
  number: 1,
  title: "t",
  author: "alice",
  draft: false,
  updatedAt: "2026-10-16T00:00:00Z",
  headSha: "h",
  url: "https://github.com/acme/app/pull/1",
  classification: null,
  ...over,
});
const done = (t1: number, stale = false) => ({ id: 1, status: "done" as const, stale, counts: { t1, t2: 0, t3: 1 } });

describe("sortRows", () => {
  it("puts current T1 first, then most recently updated", () => {
    const rows = [
      row({ number: 1, updatedAt: "2026-10-16T03:00:00Z" }),
      row({ number: 2, updatedAt: "2026-10-16T01:00:00Z", classification: done(2) }),
      row({ number: 3, updatedAt: "2026-10-16T05:00:00Z", classification: done(1, true) }),
      row({ number: 4, updatedAt: "2026-10-16T02:00:00Z", classification: done(0) }),
    ];
    expect(sortRows(rows).map((r) => r.number)).toEqual([2, 3, 1, 4]);
  });
});

describe("filterRows", () => {
  const rows = [
    row({ number: 1, title: "Fix payout" }),
    row({ number: 2, title: "Draft", draft: true, author: "bob" }),
  ];
  it("hides drafts unless asked, filters text and author", () => {
    expect(filterRows(rows, { text: "", author: "", showDrafts: false }).map((r) => r.number)).toEqual([1]);
    expect(filterRows(rows, { text: "PAYOUT", author: "", showDrafts: true }).map((r) => r.number)).toEqual([1]);
    expect(filterRows(rows, { text: "", author: "bob", showDrafts: true }).map((r) => r.number)).toEqual([2]);
  });
});

describe("selection", () => {
  it("defaults to all, remembers and drops unknown repos", () => {
    expect(loadSelection(["a/x", "a/y"])).toEqual(["a/x", "a/y"]);
    saveSelection(["a/y", "gone/z"]);
    expect(loadSelection(["a/x", "a/y"])).toEqual(["a/y"]);
  });

  it("survives broken storage", () => {
    localStorage.setItem("focal.repos", "{not json");
    expect(loadSelection(["a/x"])).toEqual(["a/x"]);
  });
});

it("builds PR paths", () => {
  expect(prPath({ repo: "acme/app", number: 7 })).toBe("/acme/app/pull/7");
});
