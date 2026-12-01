import { render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { Shell } from "../src/App.js";
import { json, mockFetch } from "./fetch.js";

const Where = () => <span data-testid="search">{useLocation().search}</span>;

describe("Shell", () => {
  const renderShellAt = (path: string) => {
    mockFetch({
      "GET /api/me": () => json({ login: "alice", avatarUrl: "https://avatars.githubusercontent.com/u/1" }),
    });
    render(
      <MemoryRouter initialEntries={[path]}>
        <Shell>
          <p>body</p>
        </Shell>
      </MemoryRouter>,
    );
    return screen.getByRole("navigation", { name: "Breadcrumb" });
  };

  it("links a PR page back to the open pull requests", async () => {
    const crumbs = renderShellAt("/acme/app/pull/12");
    expect(within(crumbs).getByRole("link", { name: "Open pull requests" })).toHaveAttribute("href", "/");
    expect(crumbs).toHaveTextContent("Open pull requests/acme/app/#12");
    expect(within(crumbs).getByText("#12")).toHaveAttribute("aria-current", "page");
    await screen.findByText("alice");
  });

  it("marks the open pull requests as the current page on the inbox", async () => {
    const crumbs = renderShellAt("/");
    expect(within(crumbs).queryByRole("link")).toBeNull();
    expect(within(crumbs).getByText("Open pull requests")).toHaveAttribute("aria-current", "page");
    await screen.findByText("alice");
  });

  it("shows the logged-in user", async () => {
    mockFetch({
      "GET /api/me": () => json({ login: "alice", avatarUrl: "https://avatars.githubusercontent.com/u/1" }),
    });
    render(
      <MemoryRouter>
        <Shell>
          <p>body</p>
        </Shell>
      </MemoryRouter>,
    );
    expect(await screen.findByText("alice")).toBeInTheDocument();
  });

  it("shows a retry link instead of looping when login keeps failing", async () => {
    vi.stubGlobal("location", { ...window.location, assign: vi.fn() });
    sessionStorage.setItem("focal.loginAt", String(Date.now()));
    mockFetch({ "GET /api/me": () => json({ error: "Not logged in" }, 401) });
    render(
      <MemoryRouter>
        <Shell>
          <p>body</p>
        </Shell>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Could not log you in.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Try again" })).toHaveAttribute("href", "/auth/login");
  });

  it.each([
    ["not_allowed", "Your GitHub account is not in an organization allowed to use Focal.", false],
    ["access_denied", "GitHub login was cancelled.", true],
    ["bogus", "Login failed.", true],
  ])("shows the %s login error without redirecting", async (code, text, canRetry) => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { fn } = mockFetch({ "GET /api/me": () => json({ error: "Not logged in" }, 401) });
    render(
      <MemoryRouter initialEntries={[`/?login_error=${code}`]}>
        <Shell>
          <p>body</p>
        </Shell>
        <Where />
      </MemoryRouter>,
    );
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Try again" }) !== null).toBe(canRetry);
    expect(screen.queryByText("body")).toBeNull();
    expect(screen.getByTestId("search")).toHaveTextContent("");
    expect(fn).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});
