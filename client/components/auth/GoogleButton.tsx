"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { Button } from "@components/ui/Button";
import api, { apiErrorMessage } from "@lib/api";
import { useAuthStore } from "@hooks/useAuthStore";

/**
 * "Sign in with Google" / "Sign up with Google" using Google Identity Services.
 *
 * Flow: Google renders its own button → the user picks an account in Google's popup →
 * Google hands us a signed ID token → we POST it to /auth/google → the server verifies it
 * and returns the same session (token + user) as a normal login. The same endpoint creates
 * the account on first use, so one button serves both the login and signup pages.
 *
 * Setup: set NEXT_PUBLIC_GOOGLE_CLIENT_ID (and GOOGLE_CLIENT_ID on the server) — see README.
 */

export const GOOGLE_CLIENT_ID = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? "";
/** False when no client ID is configured; pages hide the Google UI entirely in that case. */
export const isGoogleAuthEnabled = GOOGLE_CLIENT_ID.trim().length > 0;

// ─── Minimal typings for the parts of Google Identity Services we use ────────

interface GoogleCredentialResponse {
  credential?: string;
}

interface GoogleButtonConfig {
  type: "standard";
  theme: "outline" | "filled_blue" | "filled_black";
  size: "large" | "medium" | "small";
  text: "signin_with" | "signup_with" | "continue_with" | "signin";
  shape: "rectangular" | "pill";
  logo_alignment: "left" | "center";
  width: number;
}

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: {
            client_id: string;
            callback: (response: GoogleCredentialResponse) => void;
            auto_select?: boolean;
            cancel_on_tap_outside?: boolean;
          }) => void;
          renderButton: (parent: HTMLElement, options: GoogleButtonConfig) => void;
          disableAutoSelect: () => void;
        };
      };
    };
  }
}

// ─── Script loading / one-time initialisation (shared across mounts) ─────────

const GSI_SRC = "https://accounts.google.com/gsi/client";
let gsiPromise: Promise<void> | null = null;

function loadGoogleScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("No window"));
  if (window.google?.accounts?.id) return Promise.resolve();
  if (gsiPromise) return gsiPromise;

  gsiPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = GSI_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gsiPromise = null; // allow a retry
      script.remove();
      reject(new Error("Google script failed to load"));
    };
    document.head.appendChild(script);
  });
  return gsiPromise;
}

// Google warns if initialize() runs more than once, so it runs once and forwards to whichever
// button is currently mounted.
let initialised = false;
let activeHandler: ((credential: string) => void) | null = null;

function ensureInitialised() {
  if (initialised || !window.google?.accounts?.id) return;
  window.google.accounts.id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: (response) => {
      if (response.credential) activeHandler?.(response.credential);
    },
    auto_select: false,
    cancel_on_tap_outside: true,
  });
  initialised = true;
}

// ─── Components ──────────────────────────────────────────────────────────────

/** A thin "or" rule used between the Google button and the email form. */
export function AuthDivider({ label = "or" }: { label?: string }) {
  return (
    <div className="my-6 flex items-center gap-3 text-xs uppercase tracking-wider text-faint" role="separator">
      <span className="h-px flex-1 bg-line" />
      {label}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

interface GoogleButtonProps {
  /** Which label Google draws on the button. */
  text: "signin_with" | "signup_with" | "continue_with";
  /** Where to go after a successful sign-in. Must be a same-site relative path. */
  redirectTo?: string;
  /** Called with a human-readable message when sign-in fails. */
  onError?: (message: string) => void;
  /** Lets the parent page disable its own form while Google sign-in is in flight. */
  onBusyChange?: (busy: boolean) => void;
  /** Greys the button out (e.g. while the email form is submitting). */
  disabled?: boolean;
}

type ScriptStatus = "loading" | "ready" | "error";

export function GoogleButton({ text, redirectTo = "/chats", onError, onBusyChange, disabled }: GoogleButtonProps) {
  const router = useRouter();
  const { resolvedTheme } = useTheme();
  const setAuth = useAuthStore((state) => state.setAuth);

  const containerRef = React.useRef<HTMLDivElement>(null);
  const [status, setStatus] = React.useState<ScriptStatus>("loading");
  const [width, setWidth] = React.useState(0);
  const [busy, setBusy] = React.useState(false);

  // Always call the latest props/handlers without re-initialising Google.
  const latest = React.useRef({ redirectTo, onError, onBusyChange });
  latest.current = { redirectTo, onError, onBusyChange };

  const loadScript = React.useCallback(() => {
    setStatus("loading");
    loadGoogleScript()
      .then(() => {
        ensureInitialised();
        setStatus("ready");
      })
      .catch(() => {
        setStatus("error");
        latest.current.onError?.(
          "Couldn't load Google sign-in. Check your connection or ad-blocker, then try again."
        );
      });
  }, []);

  React.useEffect(() => {
    if (!isGoogleAuthEnabled) return;
    loadScript();
  }, [loadScript]);

  // Handle the credential Google returns for this mounted button.
  React.useEffect(() => {
    const handler = async (credential: string) => {
      setBusy(true);
      latest.current.onBusyChange?.(true);
      latest.current.onError?.("");
      try {
        const res = await api.post("/auth/google", { credential });
        const { user, token, isNewUser } = res.data.data;
        setAuth(user, token); // the chat layout opens the socket once it sees the token

        if (isNewUser) {
          toast.success(`Welcome, ${String(user.name).split(" ")[0]}!`, {
            description: `Your username is @${user.username}. You can change it in Settings.`,
          });
        }

        // Only follow same-site relative redirects (blocks "//evil.com" style open redirects).
        const target = latest.current.redirectTo;
        const safe = target && target.startsWith("/") && !target.startsWith("//");
        router.push(safe ? target : "/chats");
      } catch (err) {
        latest.current.onError?.(apiErrorMessage(err, "Couldn't sign you in with Google. Please try again."));
        setBusy(false);
        latest.current.onBusyChange?.(false);
      }
    };

    activeHandler = (credential) => void handler(credential);
    return () => {
      activeHandler = null;
    };
  }, [router, setAuth]);

  // Google's button is drawn at a fixed pixel width (200–400), so follow the container's width.
  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Ignore 0: a hidden/detached element reports no width, and keeping the last real one avoids a blank button.
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // (Re)draw Google's button when the script is ready, the theme changes or the width changes.
  React.useEffect(() => {
    const el = containerRef.current;
    if (status !== "ready" || !el || width === 0 || !window.google?.accounts?.id) return;

    el.innerHTML = "";
    window.google.accounts.id.renderButton(el, {
      type: "standard",
      theme: resolvedTheme === "dark" ? "filled_black" : "outline",
      size: "large",
      text,
      shape: "rectangular",
      logo_alignment: "left",
      width: Math.min(400, Math.max(200, width)),
    });
  }, [status, resolvedTheme, text, width]);

  if (!isGoogleAuthEnabled) return null;

  return (
    <div className="w-full" aria-busy={busy}>
      {status === "error" && (
        <Button type="button" variant="secondary" size="lg" className="w-full" onClick={loadScript}>
          Google unavailable — tap to retry
        </Button>
      )}

      {/* Always mounted (hidden on error) so the width observer keeps watching the same element. */}
      <div className={status === "error" ? "hidden" : "relative"}>
        {status === "loading" && (
          <div className="h-11 w-full animate-pulse rounded-md border border-line bg-sunken" aria-hidden />
        )}
        {/* Google draws its (iframe) button in here.
            Match the iframe's light color-scheme so browsers in dark mode keep it transparent
            instead of painting an opaque white backdrop behind the rounded button. */}
        <div
          ref={containerRef}
          style={{ colorScheme: "light" }}
          className={
            (busy || disabled ? "pointer-events-none opacity-60 " : "") +
            "flex min-h-11 w-full justify-center " +
            (status === "loading" ? "absolute inset-0 opacity-0" : "")
          }
        />
      </div>

      {busy && (
        <p className="mt-2 text-center text-sm text-muted" role="status">
          Signing you in…
        </p>
      )}
    </div>
  );
}
