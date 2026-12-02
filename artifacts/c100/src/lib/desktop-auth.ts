/**
 * Desktop-specific auth for the Tauri build.
 *
 * Detection: Tauri 2 always injects `__TAURI_INTERNALS__` into `window`, so
 * `IS_TAURI` is the reliable runtime check.
 *
 * Flow:
 *   1. App startup  → initDesktop() sets setBaseUrl + setAuthTokenGetter.
 *   2. No token     → login page calls startDesktopLogin(), system browser opens.
 *   3. Server OIDC  → /api/desktop-auth/login → Replit OIDC → /api/desktop-auth/callback
 *                     → redirects to c100ops://auth?token=<session_id>
 *   4. Deep-link    → listenForDesktopAuthCallback() stores token, reloads app.
 *   5. Next launch  → initDesktop() re-registers getter; useAuth fetches /api/auth/user
 *                     with Bearer token, sees existing session.
 *   6. Logout       → desktopLogout() clears token, calls /api/mobile-auth/logout, reloads.
 */

import { setBaseUrl, setAuthTokenGetter } from "@workspace/api-client-react";

export const IS_TAURI =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const DESKTOP_API_URL =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, "") ??
  null;

const TOKEN_KEY = "c100-desktop-token";
const STARTUP_LINK_HANDLED = "c100-desktop-startup-link-handled";
export const DESKTOP_AUTH_RETRY_EVENT = "c100:desktop-auth-retry";

function showDesktopAuthRetry(): void {
  window.dispatchEvent(new Event(DESKTOP_AUTH_RETRY_EVENT));
}

// ---------------------------------------------------------------------------
// Token storage (localStorage, cleared on explicit logout only)
// ---------------------------------------------------------------------------

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function saveDesktopToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearDesktopToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

// ---------------------------------------------------------------------------
// Initialisation — call once at module scope in App.tsx before any renders
// ---------------------------------------------------------------------------

export function initDesktop(): void {
  if (!IS_TAURI) return;

  if (!DESKTOP_API_URL) {
    throw new Error(
      "[C100 Desktop] VITE_API_URL is required in desktop builds.\n" +
        "Add it to GitHub Actions repository secrets and rebuild the installer.",
    );
  }

  setBaseUrl(DESKTOP_API_URL);
  setAuthTokenGetter(getStoredToken);
}

// ---------------------------------------------------------------------------
// Login — open the system browser to start the server-side OIDC + PKCE flow
// ---------------------------------------------------------------------------

export async function startDesktopLogin(): Promise<void> {
  if (!DESKTOP_API_URL) throw new Error("Desktop sign-in is unavailable.");
  const { open } = await import("@tauri-apps/plugin-shell");
  await open(`${DESKTOP_API_URL}/api/desktop-auth/login`);
}

// ---------------------------------------------------------------------------
// Deep-link callback listener
// After successful OIDC, the server redirects to c100ops://auth?token=<sid>.
// This listener captures that token, stores it, and reloads the app so the
// normal useAuth flow picks it up with the Bearer token attached.
// ---------------------------------------------------------------------------

export async function listenForDesktopAuthCallback(): Promise<() => void> {
  const { getCurrent, onOpenUrl } = await import("@tauri-apps/plugin-deep-link");
  let handledInThisDocument = false;
  const handleUrls = (urls: string[]) => {
    if (handledInThisDocument) return;
    for (const url of urls) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        continue;
      }
      if (parsed.protocol !== "c100ops:" || parsed.host !== "auth" ||
          (parsed.pathname !== "" && parsed.pathname !== "/") ||
          parsed.username || parsed.password) continue;
      const token = parsed.searchParams.get("token");
      try {
        // getCurrent can still hold the last callback after a WebView reload.
        // A marker in this WebView prevents replay after reload or sign-out.
        sessionStorage.setItem(STARTUP_LINK_HANDLED, "1");
        if (token && !parsed.searchParams.has("error")) {
          if (token === getStoredToken()) return;
          saveDesktopToken(token);
          handledInThisDocument = true;
          window.location.reload();
          return;
        }
      } catch {
        // Never display or log the callback URL or its contents.
      }
      showDesktopAuthRetry();
      return;
    }
  };
  // Subscribe first so a callback arriving as the window mounts is not lost.
  const unlisten = await onOpenUrl(handleUrls);
  try {
    if (!sessionStorage.getItem(STARTUP_LINK_HANDLED)) {
      const urls = await getCurrent();
      if (!sessionStorage.getItem(STARTUP_LINK_HANDLED) && urls?.length) handleUrls(urls);
    }
  } catch {
    // Live callbacks remain available if startup lookup fails.
  }
  return unlisten;
}

// ---------------------------------------------------------------------------
// Authenticated fetch — use in every Executive Suite raw-fetch call
//
// In the Tauri desktop build the webview does not share a cookie session with
// the production server. Every protected request must therefore carry the
// Bearer session token and resolve against DESKTOP_API_URL. In the web build,
// the existing cookie-session / relative-URL path is left completely unchanged.
// ---------------------------------------------------------------------------

export async function apiFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const url = IS_TAURI && DESKTOP_API_URL ? `${DESKTOP_API_URL}${path}` : path;

  if (!IS_TAURI) return fetch(url, init);

  const token = getStoredToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);

  return fetch(url, { ...init, headers });
}

// ---------------------------------------------------------------------------
// Logout — clear token, notify server, reload
// ---------------------------------------------------------------------------

export async function desktopLogout(): Promise<void> {
  const token = getStoredToken();
  clearDesktopToken();

  if (token && DESKTOP_API_URL) {
    try {
      await fetch(`${DESKTOP_API_URL}/api/mobile-auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // best-effort — clear locally regardless
    }
  }

  window.location.reload();
}
