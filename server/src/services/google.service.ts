import { OAuth2Client } from "google-auth-library";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";

/** The fields we use from a verified Google ID token. */
export interface GoogleProfile {
  /** Google's stable, unique account id. Never changes, even if the email does. */
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
}

// The client ID is passed per call (as the expected `audience`), so one client is enough.
// It caches Google's public signing certificates and refreshes them as they rotate.
const googleClient = new OAuth2Client();

/** Transport problems (DNS, timeout, Google down) are not the user's fault — report them differently. */
function isTransportError(error: unknown): boolean {
  const e = error as { code?: unknown; response?: unknown; name?: string } | null;
  if (!e || typeof e !== "object") return false;
  if (e.name === "GaxiosError") return true;
  if (e.response) return true;
  return typeof e.code === "string" && /^(E[A-Z]+|UND_ERR.*)$/.test(e.code);
}

/**
 * Verifies a Google ID token (the `credential` returned by "Sign in with Google")
 * and returns the trusted profile inside it.
 *
 * `verifyIdToken` checks the signature against Google's published keys, the issuer,
 * the expiry, and that the token was issued for OUR client ID (`audience`) — so a
 * token minted for some other app can never be used to sign in here.
 */
export async function verifyGoogleCredential(credential: string): Promise<GoogleProfile> {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new ApiError(503, "Google sign-in isn't configured on this server.");
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch (error) {
    // The library's messages can embed the whole token (and the email inside it) after a ": " — keep only the reason.
    const reason = String((error as Error)?.message ?? "unknown error").split(": ")[0].slice(0, 120);
    console.error("Google ID token verification failed:", reason);
    if (isTransportError(error)) {
      throw new ApiError(502, "We couldn't reach Google to verify your sign-in. Please try again in a moment.");
    }
    throw new ApiError(401, "Google sign-in failed. Please try again.");
  }

  if (!payload?.sub || !payload.email) {
    throw new ApiError(401, "Google sign-in failed. Please try again.");
  }

  // An unverified address could belong to someone else — never trust it for sign-in or linking.
  if (payload.email_verified !== true) {
    throw new ApiError(403, "Your Google account's email address isn't verified.");
  }

  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name ?? null,
    picture: payload.picture ?? null,
  };
}
