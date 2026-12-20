import crypto from "crypto";
import { env } from "../config/env.js";

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServerConfig {
  iceServers: IceServerEntry[];
  iceTransportPolicy: "all" | "relay";
  relayConfigured: boolean;
  ttlSeconds: number;
  source: "coturn-rest" | "cloudflare" | "metered" | "static" | "stun-only";
}

const DEFAULT_STUN_URLS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
];

function splitUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

function getStunUrls(): string[] {
  const configured = splitUrls(env.STUN_URLS);
  return configured.length > 0 ? configured : DEFAULT_STUN_URLS;
}

function getTtlSeconds(): number {
  const parsed = Number.parseInt(env.TURN_TTL_SECONDS, 10);
  if (!Number.isFinite(parsed)) return 3600;
  return Math.max(60, Math.min(86400, parsed));
}

function hasTurnUrl(servers: IceServerEntry[]): boolean {
  return servers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => /^turns?:/i.test(url));
  });
}

// Short-lived cache for hosted provider API calls so multiple callers don't hammer
// external TURN APIs on every call setup.
let cachedProviderResult: { expiresAt: number; servers: IceServerEntry[]; source: "cloudflare" | "metered"; ttlSeconds: number } | null = null;
let warnedMissingTurn = false;

/**
 * Generates time-limited coturn REST API credentials (`use-auth-secret`).
 * Spec: https://datatracker.ietf.org/doc/html/draft-uberti-behave-turn-rest-00
 */
function buildCoturnRestServer(userId: string, ttlSeconds: number): IceServerEntry | null {
  const urls = splitUrls(env.TURN_URLS);
  if (urls.length === 0 || !env.TURN_SECRET) return null;

  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const username = `${expiresAt}:${userId}`;
  const credential = crypto
    .createHmac("sha1", env.TURN_SECRET)
    .update(username)
    .digest("base64");

  return { urls, username, credential };
}

function buildStaticTurnServer(): IceServerEntry | null {
  const urls = splitUrls(env.TURN_URLS);
  if (urls.length === 0 || !env.TURN_USERNAME || !env.TURN_CREDENTIAL) return null;

  return {
    urls,
    username: env.TURN_USERNAME,
    credential: env.TURN_CREDENTIAL,
  };
}

async function fetchCloudflareTurnServers(ttlSeconds: number): Promise<IceServerEntry[] | null> {
  if (!env.CLOUDFLARE_TURN_KEY_ID || !env.CLOUDFLARE_TURN_API_TOKEN) return null;

  if (cachedProviderResult?.source === "cloudflare" && Date.now() < cachedProviderResult.expiresAt) {
    return cachedProviderResult.servers;
  }

  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CLOUDFLARE_TURN_KEY_ID)}/credentials/generate-ice-servers`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: ttlSeconds }),
      signal: controller.signal,
    });

    if (!res.ok) {
      console.error(`Cloudflare TURN API returned ${res.status}`);
      return null;
    }

    const data = (await res.json()) as { iceServers?: IceServerEntry | IceServerEntry[] };
    const servers = Array.isArray(data.iceServers)
      ? data.iceServers
      : data.iceServers
        ? [data.iceServers]
        : [];

    if (servers.length === 0) return null;

    // Reuse generated credentials for half their TTL (capped at 10 minutes).
    const cacheMs = Math.min(Math.floor((ttlSeconds * 1000) / 2), 10 * 60 * 1000);
    cachedProviderResult = {
      expiresAt: Date.now() + cacheMs,
      servers,
      source: "cloudflare",
      ttlSeconds,
    };
    return servers;
  } catch (err) {
    console.error("Failed to fetch Cloudflare TURN credentials:", (err as Error).message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchMeteredTurnServers(): Promise<IceServerEntry[] | null> {
  if (!env.METERED_TURN_DOMAIN || !env.METERED_TURN_API_KEY) return null;

  if (cachedProviderResult?.source === "metered" && Date.now() < cachedProviderResult.expiresAt) {
    return cachedProviderResult.servers;
  }

  const domain = env.METERED_TURN_DOMAIN.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const endpoint = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_TURN_API_KEY)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    if (!res.ok) {
      console.error(`Metered TURN API returned ${res.status}`);
      return null;
    }

    const servers = (await res.json()) as IceServerEntry[];
    if (!Array.isArray(servers) || servers.length === 0) return null;

    cachedProviderResult = {
      expiresAt: Date.now() + 10 * 60 * 1000,
      servers,
      source: "metered",
      ttlSeconds: 3600,
    };
    return servers;
  } catch (err) {
    console.error("Failed to fetch Metered TURN credentials:", (err as Error).message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Returns WebRTC ICE server configuration for the authenticated caller.
 * Supports (in priority order):
 *   1. Self-hosted coturn with time-limited HMAC-SHA1 credentials (TURN_URLS + TURN_SECRET)
 *   2. Cloudflare Realtime/Calls TURN API (CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN)
 *   3. Metered.ca TURN API (METERED_TURN_DOMAIN + METERED_TURN_API_KEY)
 *   4. Static TURN credentials stored server-side (TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL)
 *   5. STUN-only fallback (cross-network symmetric NAT calls will require TURN)
 */
export async function getIceServerConfig(userId: string): Promise<IceServerConfig> {
  const ttlSeconds = getTtlSeconds();
  const stunEntry: IceServerEntry = { urls: getStunUrls() };
  const iceTransportPolicy = env.TURN_ICE_TRANSPORT_POLICY;

  // 1. Self-hosted coturn REST HMAC credentials
  const coturn = buildCoturnRestServer(userId, ttlSeconds);
  if (coturn) {
    return {
      iceServers: [stunEntry, coturn],
      iceTransportPolicy,
      relayConfigured: true,
      ttlSeconds,
      source: "coturn-rest",
    };
  }

  // 2. Cloudflare TURN API
  const cloudflare = await fetchCloudflareTurnServers(ttlSeconds);
  if (cloudflare) {
    const iceServers = [stunEntry, ...cloudflare];
    return {
      iceServers,
      iceTransportPolicy,
      relayConfigured: hasTurnUrl(iceServers),
      ttlSeconds,
      source: "cloudflare",
    };
  }

  // 3. Metered.ca TURN API
  const metered = await fetchMeteredTurnServers();
  if (metered) {
    const hasStun = metered.some((s) =>
      (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^stuns?:/i.test(u))
    );
    const iceServers = hasStun ? metered : [stunEntry, ...metered];
    return {
      iceServers,
      iceTransportPolicy,
      relayConfigured: hasTurnUrl(iceServers),
      ttlSeconds,
      source: "metered",
    };
  }

  // 4. Static server-side TURN credentials
  const staticTurn = buildStaticTurnServer();
  if (staticTurn) {
    return {
      iceServers: [stunEntry, staticTurn],
      iceTransportPolicy,
      relayConfigured: true,
      ttlSeconds,
      source: "static",
    };
  }

  if (!warnedMissingTurn) {
    warnedMissingTurn = true;
    console.warn(
      "[WebRTC] No TURN relay server is configured on the backend. Calls between users on different networks or symmetric NATs (e.g. Wi-Fi to mobile data) may fail. Configure TURN_URLS + TURN_SECRET, Cloudflare TURN, or Metered TURN in server/.env."
    );
  }

  // Only allow "relay" policy when a TURN server is actually available.
  return {
    iceServers: [stunEntry],
    iceTransportPolicy: "all",
    relayConfigured: false,
    ttlSeconds: 300,
    source: "stun-only",
  };
}
