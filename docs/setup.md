# Setup, Environment Variables & Scripts

## Prerequisites

- **Node.js**: `v20.0.0` or higher
- **PostgreSQL**: Local instance or cloud provider (Supabase, Neon, Railway, etc.)
- **Upstash Redis**: Active REST URL & Token
- **Cloudinary**: Cloud name, API key, and API secret
- **Resend**: API key for OTP verification and password reset emails

## Environment Variables

### Backend (`server/.env`)

| Variable | Required | Description | Example |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | Yes | Environment mode | `development` / `production` |
| `PORT` | No | Server listening port (default: 5000) | `5000` |
| `CLIENT_URL` | Yes | Frontend origin URL(s) for CORS (comma-separated) | `http://localhost:3000` |
| `CLIENT_ORIGINS` | No | Additional allowed CORS origins (comma-separated) | `https://app.example.com` |
| `DATABASE_URL` | Yes | PostgreSQL connection string | `postgresql://user:pass@localhost:5432/quickconnect` |
| `UPSTASH_REDIS_REST_URL` | Yes | Upstash Redis REST API URL | `https://xxxx.upstash.io` |
| `UPSTASH_REDIS_REST_TOKEN` | Yes | Upstash Redis REST API Token | `AXXX...` |
| `JWT_SECRET` | Yes | Secret key for signing JWTs (min 32 chars) | `your_super_secret_jwt_key_min_32_chars` |
| `ENCRYPTION_KEY` | No | Optional dedicated secret for DB encryption (defaults to `JWT_SECRET`) | `your_db_encryption_secret_32_chars` |
| `LEGACY_ENCRYPTION_KEYS` | No | Comma-separated fallback keys when rotating encryption secrets | `old_key_1,old_key_2` |
| `COOKIE_SECRET` | Yes | Secret key for signed cookies (min 32 chars) | `your_cookie_signing_secret_min_32_chars` |
| `RESEND_API_KEY` | Yes | Resend API key for OTP delivery | `re_123456789...` |
| `EMAIL_FROM` | Yes | Sender email address for OTPs | `QuickConnect <onboarding@resend.dev>` |
| `GOOGLE_CLIENT_ID` | No | Google OAuth Web client ID; enables Google sign-in | `1234567890-abc.apps.googleusercontent.com` |
| `CLOUDINARY_CLOUD_NAME` | Yes | Cloudinary Cloud Name | `your_cloud_name` |
| `CLOUDINARY_API_KEY` | Yes | Cloudinary API Key | `1234567890` |
| `CLOUDINARY_API_SECRET` | Yes | Cloudinary API Secret | `your_cloudinary_api_secret` |
| `STUN_URLS` | No | Comma-separated STUN server URLs | `stun:stun.l.google.com:19302` |
| `TURN_URLS` | No | Comma-separated `turn:` / `turns:` relay URLs (e.g. coturn) | `turns:turn.example.com:5349` |
| `TURN_SECRET` | No | coturn `use-auth-secret` HMAC-SHA1 secret | `your_coturn_shared_secret` |
| `TURN_USERNAME` | No | Fallback static TURN username (server-side only) | `turn_user` |
| `TURN_CREDENTIAL` | No | Fallback static TURN password (server-side only) | `turn_pass` |
| `TURN_TTL_SECONDS` | No | TTL for ephemeral TURN credentials in seconds (default: 3600) | `3600` |
| `TURN_ICE_TRANSPORT_POLICY` | No | WebRTC ICE policy: `all` or `relay` (default: `all`) | `all` |
| `CLOUDFLARE_TURN_KEY_ID` | No | Cloudflare Realtime / Calls TURN key ID | `your_cf_key_id` |
| `CLOUDFLARE_TURN_API_TOKEN` | No | Cloudflare Realtime / Calls TURN API token | `your_cf_api_token` |
| `METERED_TURN_DOMAIN` | No | Metered.ca TURN API domain | `yourapp.metered.live` |
| `METERED_TURN_API_KEY` | No | Metered.ca TURN API key | `your_metered_api_key` |
| `RATE_LIMIT_WINDOW_MS` | No | Rate limit window in ms (default: 900000) | `900000` |
| `RATE_LIMIT_MAX_REQUESTS` | No | Max requests per window (default: 1000) | `1000` |

### Frontend (`client/.env.local`)

| Variable | Required | Description | Example |
| :--- | :---: | :--- | :--- |
| `NEXT_PUBLIC_API_URL` | Yes | Backend REST API endpoint (no trailing slash) | `http://localhost:5000/api` |
| `NEXT_PUBLIC_WS_URL` | Yes | Backend WebSocket URL (no trailing slash) | `http://localhost:5000` |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` | No | Google OAuth Web client ID (must match server) | `1234567890-abc.apps.googleusercontent.com` |

## Google Sign-In Setup (Optional)

If you skip this, the Google buttons stay hidden and everything else works normally.

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. **APIs & Services → OAuth consent screen**: choose *External*, fill in the app name and email, and save. While in *Testing* mode, add allowed accounts under **Test users** (or *Publish app* for public access).
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - **Authorized JavaScript origins**: add `http://localhost:3000` and your production frontend origin (no trailing slash or path).
   - **Authorized redirect URIs**: leave empty (uses Google Identity Services ID tokens).
4. Set the same **Client ID** in both `server/.env` (`GOOGLE_CLIENT_ID`) and `client/.env.local` (`NEXT_PUBLIC_GOOGLE_CLIENT_ID`). No client secret is required.
5. Apply the schema (`npm run db:migrate` or `npm run db:push` in `server/`) and restart both apps. In production, use `npm run db:migrate:prod` and rebuild the client after setting `NEXT_PUBLIC_GOOGLE_CLIENT_ID`.

### Account Linking Behavior

| Situation | Result |
| :--- | :--- |
| New Google account | Creates verified account with generated username, name, and avatar from Google. |
| Returning Google account | Signs in to the same account (even if Google email changes). |
| Existing verified email | Links Google; password keeps working. |
| Existing unverified email | Links Google, marks email verified, and clears the unverified password. |
| Unverified Google email | Rejected. |
| Google-only user uses password login | Prompted to use Google (password can be added in Settings or via *Forgot password*). |

### Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| No Google button | `NEXT_PUBLIC_GOOGLE_CLIENT_ID` is empty, or client wasn't restarted/rebuilt after setting it. |
| `origin_mismatch` in console | Add the exact page origin under *Authorized JavaScript origins*. |
| `access_denied` / "app is being tested" | Add the account under *Test users* or publish the app. |
| Server returns `503` | `GOOGLE_CLIENT_ID` is missing in `server/.env`. |
| Server returns `401` | Client ID mismatch between client and server, or server clock skew. |
| Server returns `502` | Server couldn't reach Google to fetch public keys. |
| Popup closes without signing in | Ensure COOP header is not `same-origin` (use `same-origin-allow-popups` or remove it). |

## Available Scripts

### Backend (`server/`)

```bash
npm run dev              # Start dev server with live reload (tsx)
npm run build            # Compile TypeScript to dist/
npm run start            # Start production server
npm run typecheck        # Run TypeScript typecheck
npm run db:generate      # Generate Prisma Client
npm run db:push          # Push schema changes (prototyping)
npm run db:migrate       # Run Prisma migrations (dev)
npm run db:migrate:prod  # Deploy Prisma migrations (production)
npm run db:studio        # Open Prisma Studio
```

### Frontend (`client/`)

```bash
npm run dev        # Start Next.js dev server
npm run build      # Build production bundle
npm run start      # Start production server
npm run lint       # Run ESLint
npm run typecheck  # Run TypeScript typecheck
```
