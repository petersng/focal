import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialTheme, ThemeToggle } from "../src/theme.js";

/** Stubs the system theme; flip `media.matches` and call `media.change()` to simulate an OS switch. */
function prefersDark(dark: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    matches: dark,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    change: () => listeners.forEach((fn) => fn()),
  };
  vi.stubGlobal("matchMedia", (q: string) => (q === "(prefers-color-scheme: dark)" ? media : { matches: false }));
  return media;
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
});

describe("theme", () => {
  it("follows the system until the user picks one", () => {
    prefersDark(true);
    expect(initialTheme()).toBe("dark");
    prefersDark(false);
    expect(initialTheme()).toBe("light");
    localStorage.setItem("focal.theme", "dark");
    expect(initialTheme()).toBe("dark");
  });

  it("ignores a corrupt stored value", () => {
    prefersDark(false);
    localStorage.setItem("focal.theme", "purple");
    expect(initialTheme()).toBe("light");
  });

  it("switches the page theme and remembers it", async () => {
    prefersDark(false);
    render(<ThemeToggle />);
    expect(document.documentElement.dataset.theme).toBe("light");
    await userEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("focal.theme")).toBe("dark");
    await userEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("tracks system theme changes only until the user picks one", async () => {
    const media = prefersDark(false);
    render(<ThemeToggle />);
    media.matches = true;
    act(() => media.change());
    expect(document.documentElement.dataset.theme).toBe("dark");

    await userEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
    media.matches = true;
    act(() => media.change());
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
