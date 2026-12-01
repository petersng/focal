import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { Inbox } from "../src/Inbox.js";
import { json, mockFetch } from "./fetch.js";

const pull = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `PR ${n}`,
  author: "alice",
  draft: false,
  updatedAt: `2026-10-16T0${n}:00:00Z`,
  headSha: `h${n}`,
  url: `https://github.com/acme/app/pull/${n}`,
  classification: null,
  ...over,
});

const renderInbox = (pollMs = 3000) =>
  render(
    <MemoryRouter>
      <Inbox pollMs={pollMs} />
    </MemoryRouter>,
  );

describe("Inbox", () => {
  it("lists PRs with tier counts, stale and not-classified states", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () =>
        json([
          pull(1, { classification: { id: 1, status: "done", stale: false, counts: { t1: 3, t2: 2, t3: 14 } } }),
          pull(2, { classification: { id: 2, status: "done", stale: true, counts: { t1: 0, t2: 1, t3: 1 } } }),
          pull(3),
        ]),
    });
    renderInbox();
    const r1 = (await screen.findByText("PR 1")).closest("tr")!;
    expect(within(r1).getByText("3 T1 · 2 T2 · 14 T3")).toBeInTheDocument();
    expect(within(screen.getByText("PR 2").closest("tr")!).getByText("stale")).toBeInTheDocument();
    const r3 = screen.getByText("PR 3").closest("tr")!;
    expect(within(r3).getByText("Not classified")).toBeInTheDocument();
    expect(within(r3).getByRole("button", { name: "Classify" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "PR 1" })).toHaveAttribute("href", "/acme/app/pull/1");
  });

  it("queues a classification from the list", async () => {
    const { calls } = mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(3)]),
      "POST /api/repos/acme/app/pulls/3/classify": () =>
        json({ id: 9, status: "queued", stale: false, counts: null }, 202),
    });
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: "Classify" }));
    expect(await screen.findByText("Queued")).toBeInTheDocument();
    expect(calls.some((c) => c.key === "POST /api/repos/acme/app/pulls/3/classify")).toBe(true);
  });

  it("shows the server's message when queueing is refused", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(3)]),
      "POST /api/repos/acme/app/pulls/3/classify": () =>
        json({ error: "You have 3 classifications running. Wait for one to finish." }, 429),
    });
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: "Classify" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You have 3 classifications running.");
  });

  it("renders titles as text, never HTML", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(1, { title: "<img src=x onerror=alert(1)>" })]),
    });
    renderInbox();
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(document.querySelector("img[src=x]")).toBeNull();
  });

  it("hides drafts until toggled", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(1, { draft: true, title: "WIP" })]),
    });
    renderInbox();
    await screen.findByText("No open pull requests match.");
    expect(screen.queryByText("WIP")).toBeNull();
    await userEvent.click(screen.getByLabelText("Show drafts"));
    expect(screen.getByText("WIP")).toBeInTheDocument();
  });

  it("shows loading before pulls arrive", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([]),
    });
    renderInbox();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText("No open pull requests match.")).toBeNull();
    expect(await screen.findByText("No open pull requests match.")).toBeInTheDocument();
  });

  it("fetches only newly selected repos when toggling", async () => {
    const { calls } = mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }, { fullName: "acme/api" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(1)]),
      "GET /api/repos/acme/api/pulls": () => json([pull(2, { title: "API PR" })]),
    });
    localStorage.setItem("focal.repos", JSON.stringify(["acme/app"]));
    renderInbox();
    await screen.findByText("PR 1");
    await userEvent.click(screen.getByLabelText("acme/api"));
    await screen.findByText("API PR");
    const pulls = calls.filter((c) => c.key.endsWith("/pulls")).map((c) => c.key);
    expect(pulls).toEqual(["GET /api/repos/acme/app/pulls", "GET /api/repos/acme/api/pulls"]);
  });

  it("loads every repo in batches under StrictMode, once each", async () => {
    const names = Array.from({ length: 7 }, (_, i) => `acme/r${i}`);
    const routes: Parameters<typeof mockFetch>[0] = {
      "GET /api/repos": () => json(names.map((fullName) => ({ fullName }))),
    };
    names.forEach((name, i) => {
      routes[`GET /api/repos/${name}/pulls`] = () => json([pull(1, { title: `Repo ${i} PR` })]);
    });
    const { calls } = mockFetch(routes);
    render(
      <StrictMode>
        <MemoryRouter>
          <Inbox />
        </MemoryRouter>
      </StrictMode>,
    );
    for (let i = 0; i < 7; i++) expect(await screen.findByText(`Repo ${i} PR`)).toBeInTheDocument();
    const pulls = calls.filter((c) => c.key.endsWith("/pulls")).map((c) => c.key);
    expect(pulls.sort()).toEqual(names.map((n) => `GET /api/repos/${n}/pulls`).sort());
  });

  it("retries a failed repo when toggled off and on", async () => {
    let attempt = 0;
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => (attempt++ === 0 ? json({ error: "Boom" }, 500) : json([pull(1)])),
    });
    renderInbox();
    await screen.findByText("Could not load acme/app: Boom");
    await userEvent.click(screen.getByLabelText("acme/app"));
    await userEvent.click(screen.getByLabelText("acme/app"));
    expect(await screen.findByText("PR 1")).toBeInTheDocument();
  });

  it("polls queued classifications until done", async () => {
    let n = 0;
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () =>
        json([
          pull(1, {
            classification:
              n++ < 1
                ? { id: 1, status: "queued", stale: false, counts: null }
                : { id: 1, status: "done", stale: false, counts: { t1: 1, t2: 0, t3: 0 } },
          }),
        ]),
    });
    renderInbox(20);
    expect(await screen.findByText("Queued")).toBeInTheDocument();
    expect(await screen.findByText("1 T1 · 0 T2 · 0 T3")).toBeInTheDocument();
  });

  it("shows a per-repo error without hiding other repos", async () => {
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }, { fullName: "acme/api" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(1)]),
      "GET /api/repos/acme/api/pulls": () => json({ error: "Not found" }, 404),
    });
    renderInbox();
    expect(await screen.findByText("PR 1")).toBeInTheDocument();
    expect(await screen.findByText("Could not load acme/api: Not found")).toBeInTheDocument();
  });

  it("refetches a repo when it is deselected and selected again", async () => {
    const { calls } = mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => json([pull(1)]),
    });
    renderInbox();
    await screen.findByText("PR 1");
    await userEvent.click(screen.getByText("Repositories (1)"));
    await userEvent.click(screen.getByRole("checkbox", { name: /acme\/app/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /acme\/app/ }));
    await screen.findByText("PR 1");
    expect(calls.filter((c) => c.key === "GET /api/repos/acme/app/pulls")).toHaveLength(2);
  });

  it("retries a repo that failed to load", async () => {
    let n = 0;
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => (n++ === 0 ? json({ error: "Boom" }, 500) : json([pull(1)])),
    });
    renderInbox();
    await screen.findByText(/Could not load acme\/app: Boom/);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("PR 1")).toBeInTheDocument();
  });

  it("drops a response that arrives after its repo was deselected", async () => {
    let release: (r: Response) => void = () => {};
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () => new Promise<Response>((resolve) => (release = resolve)),
    });
    renderInbox();
    await userEvent.click(await screen.findByText("Repositories (1)"));
    await userEvent.click(screen.getByRole("checkbox", { name: /acme\/app/ }));
    release(json([pull(1)]));
    await vi.waitFor(() => expect(screen.getByText("Repositories (0)")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("checkbox", { name: /acme\/app/ }));
    expect(screen.queryByText("PR 1")).toBeNull();
  });

  it("stops polling a repo after repeated failures", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let gets = 0;
    mockFetch({
      "GET /api/repos": () => json([{ fullName: "acme/app" }]),
      "GET /api/repos/acme/app/pulls": () =>
        ++gets === 1
          ? json([pull(1, { classification: { id: 1, status: "running", stale: false, counts: null } })])
          : json({ error: "Down" }, 500),
    });
    renderInbox(10);
    await screen.findByText("Classifying");
    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(() => expect(screen.getByText(/Could not load acme\/app: Down/)).toBeInTheDocument());
    expect(gets).toBe(6);
  });
});
