import { z } from "zod";
import dotenv from "dotenv";

dotenv.config();

const optionalTrimmed = () =>
  z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined);

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.string().default("5000"),
  // Supports one origin or a comma-separated allowlist (trailing slashes normalised away).
  CLIENT_URL: z
    .string()
    .min(1)
    .refine((value) => {
      const entries = value
        .split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean);
      if (entries.length === 0) return false;
      return entries.every((entry) => {
        try {
          new URL(entry);
          return true;
        } catch {
          return false;
        }
      });
    }, "CLIENT_URL must contain valid URL(s)")
    .transform((value) =>
      value
        .split(",")[0]
        .trim()
        .replace(/\/+$/, "")
    ),
  CLIENT_ORIGINS: z
    .string()
    .optional()
    .refine((value) => {
      if (!value) return true;
      const entries = value
        .split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean);
      return entries.every((entry) => {
        try {
          new URL(entry);
          return true;
        } catch {
          return false;
        }
      });
    }, "CLIENT_ORIGINS must contain valid URL(s)"),

  DATABASE_URL: z.string(),

  UPSTASH_REDIS_REST_URL: z.string().url(),
  UPSTASH_REDIS_REST_TOKEN: z.string(),

  JWT_SECRET: z.string().min(32),

  // Optional dedicated secret for DB encryption (defaults to JWT_SECRET).
  ENCRYPTION_KEY: optionalTrimmed(),
  LEGACY_ENCRYPTION_KEYS: optionalTrimmed(),

  COOKIE_SECRET: z.string().min(32),

  RESEND_API_KEY: z.string(),
  EMAIL_FROM: z.string(),

  // Google OAuth (Sign in with Google). Optional: when unset, the Google endpoint
  // answers 503 and the rest of the app keeps working exactly as before.
  GOOGLE_CLIENT_ID: optionalTrimmed(),

  CLOUDINARY_CLOUD_NAME: z.string(),
  CLOUDINARY_API_KEY: z.string(),
  CLOUDINARY_API_SECRET: z.string(),

  // ── WebRTC STUN / TURN configuration (all optional, never hardcoded) ──
  STUN_URLS: optionalTrimmed(),
  // Comma-separated turn:/turns: URLs (e.g. coturn).
  TURN_URLS: optionalTrimmed(),
  // Preferred for production: coturn `use-auth-secret` REST API HMAC-SHA1 secret.
  TURN_SECRET: optionalTrimmed(),
  // Fallback static TURN credentials (kept server-side, never bundled in client JS).
  TURN_USERNAME: optionalTrimmed(),
  TURN_CREDENTIAL: optionalTrimmed(),
  TURN_TTL_SECONDS: z.string().default("3600"),
  TURN_ICE_TRANSPORT_POLICY: z.enum(["all", "relay"]).default("all"),

  // Hosted TURN provider option 1: Cloudflare Realtime / Calls TURN API.
  CLOUDFLARE_TURN_KEY_ID: optionalTrimmed(),
  CLOUDFLARE_TURN_API_TOKEN: optionalTrimmed(),

  // Hosted TURN provider option 2: Metered.ca TURN REST API.
  METERED_TURN_DOMAIN: optionalTrimmed(),
  METERED_TURN_API_KEY: optionalTrimmed(),

  RATE_LIMIT_WINDOW_MS: z.string().default("900000"),
  RATE_LIMIT_MAX_REQUESTS: z.string().default("1000"),
});

const rawClientOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(
    "Invalid or missing environment variables:\n",
    parsed.error.flatten().fieldErrors
  );
  process.exit(1);
}

const extraOrigins = (parsed.data.CLIENT_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

export const clientOrigins = [...new Set([...rawClientOrigins, ...extraOrigins])];

export const env = parsed.data;

export type Env = typeof env;
