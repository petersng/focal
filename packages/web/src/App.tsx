import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Link, Outlet, Route, Routes, useMatch, useParams, useSearchParams } from "react-router";
import { ApiError, getJson } from "./api.js";
import { Inbox } from "./Inbox.js";
import { PrView } from "./PrView.js";
import { ThemeToggle } from "./theme.js";

interface Me {
  login: string;
  avatarUrl: string;
}

const LOGIN_ERRORS: Record<string, string> = {
  access_denied: "GitHub login was cancelled.",
  invalid_state: "The login attempt expired or was not started here.",
  exchange_failed: "GitHub did not accept the login.",
  not_allowed: "Your GitHub account is not in an organization allowed to use Focal.",
  github_error: "GitHub could not be reached to finish the login.",
};

async function logout(): Promise<void> {
  // Logout answers 204 with no body, so it bypasses the JSON client; failures still end on the logged-out page.
  await fetch("/auth/logout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
  window.location.assign("/logged-out");
}

const PR_PATH = "/:owner/:repo/pull/:n";

/** Trail from the open pull requests to the current page; the last crumb is the page itself. */
function Breadcrumbs() {
  const pr = useMatch(PR_PATH)?.params;
  const trail = pr ? [`${pr.owner}/${pr.repo}`, `#${pr.n}`] : [];
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      {trail.length ? <Link to="/">Open pull requests</Link> : <span aria-current="page">Open pull requests</span>}
      {trail.map((crumb, i) => (
        <Fragment key={crumb}>
          <span className="sep" aria-hidden="true">
            /
          </span>
          <span aria-current={i === trail.length - 1 ? "page" : undefined}>{crumb}</span>
        </Fragment>
      ))}
    </nav>
  );
}

/**
 * Page chrome: header with the theme switch, current user and log out button, and a breadcrumb bar back to the
 * open pull requests. Shows a retry prompt when login keeps failing, or the reason when the server redirected
 * back with `?login_error=` (the param is then cleared from the URL).
 */
export function Shell({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loginFailed, setLoginFailed] = useState(false);
  const [params, setParams] = useSearchParams();
  const [loginError] = useState(() => params.get("login_error"));

  useEffect(() => {
    if (loginError === null) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("login_error");
        return next;
      },
      { replace: true },
    );
  }, [loginError, setParams]);

  useEffect(() => {
    if (loginError !== null) return;
    getJson<Me>("/api/me").then(setMe, (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) setLoginFailed(true);
    });
  }, [loginError]);

  return (
    <div className="app">
      <header className="top">
        <Link to="/" className="brand">
          Focal
        </Link>
        <span className="me">
          <ThemeToggle />
          {me && (
            <>
              <img src={me.avatarUrl} alt="" width={20} height={20} />
              <span>{me.login}</span>
              <button type="button" onClick={() => void logout()}>
                Log out
              </button>
            </>
          )}
        </span>
      </header>
      {loginError !== null ? (
        <main className="center">
          <p role="alert">{LOGIN_ERRORS[loginError] ?? "Login failed."}</p>
          {loginError !== "not_allowed" && <a href="/auth/login">Try again</a>}
        </main>
      ) : loginFailed ? (
        <main className="center">
          <p>Could not log you in.</p>
          <a href="/auth/login">Try again</a>
        </main>
      ) : (
        <>
          <Breadcrumbs />
          <main>{children}</main>
        </>
      )}
    </div>
  );
}

/** Shell as a layout route, so it stays mounted (and keeps its user) while the page below it changes. */
function ShellLayout() {
  return (
    <Shell>
      <Outlet />
    </Shell>
  );
}

/** Keys the PR page by its params so navigating between pull requests resets all of its state. */
function PrRoute() {
  const { owner, repo, n } = useParams();
  return <PrView key={`${owner}/${repo}/${n}`} />;
}

/** Route table for the SPA. */
export function App() {
  return (
    <Routes>
      <Route
        path="/logged-out"
        element={
          <main className="center">
            <p>You are logged out.</p>
            <a href="/auth/login">Log in</a>
          </main>
        }
      />
      <Route element={<ShellLayout />}>
        <Route path="/" element={<Inbox />} />
        <Route path={PR_PATH} element={<PrRoute />} />
        <Route path="*" element={<p>Page not found.</p>} />
      </Route>
    </Routes>
  );
}
