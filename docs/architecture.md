# Architecture & Project Structure

## Overview

QuickConnect consists of two applications:

- **`client/`** — Next.js 15 (App Router) frontend with React 19, Tailwind CSS v4, Zustand, TanStack Query, and Socket.io Client.
- **`server/`** — Express 5 REST API and Socket.io server backed by PostgreSQL (Prisma ORM 7 with `@prisma/adapter-pg`) and Upstash Redis.

Message text and email addresses are encrypted at rest (AES-256-CBC, key derived from `ENCRYPTION_KEY` or `JWT_SECRET`); this is not end-to-end encryption.

## Project Structure

```text
quick-connect/
├── client/                     # Next.js 15 Frontend Application
│   ├── app/                    # Next.js App Router
│   │   ├── (auth)/             # Authentication routes (login, signup, verify-email, forgot-password)
│   │   ├── (chat)/             # Protected chat application routes (chats, profile)
│   │   ├── globals.css         # Tailwind CSS v4 design tokens & styles
│   │   ├── layout.tsx          # Root HTML layout and providers
│   │   └── page.tsx            # Landing page
│   ├── components/             # Reusable UI components
│   │   ├── auth/               # Auth cards and Google sign-in button
│   │   ├── chat/               # Message bubbles, input, header, call overlay, forward modal, lightbox
│   │   ├── profile/            # User profile management panel
│   │   ├── sidebar/            # Conversation list, search, group creation modal
│   │   ├── ui/                 # Core button, input, dialog, and avatar primitives
│   │   ├── FooterWordmark.tsx  # Outlined footer display wordmark
│   │   └── Logo.tsx            # Brand logo mark and wordmark
│   ├── hooks/                  # Zustand stores (useAuthStore, useChatStore, useCallStore, useSocketStore, useUIStore)
│   ├── lib/                    # Axios API client, WebRTC helpers, session cleanup, and utilities
│   ├── eslint.config.mjs       # ESLint flat config (Next.js + TypeScript)
│   ├── middleware.ts           # Route protection and auth redirects
│   └── package.json            # Client package dependencies
│
├── server/                     # Express.js Backend Application
│   ├── prisma/                 # Database schema and migrations
│   │   └── schema.prisma       # Prisma data model definition
│   ├── src/
│   │   ├── config/             # Config loaders (env, prisma, redis, mail, cloudinary)
│   │   ├── controllers/        # Request handlers (auth, call, chat, message, user, media)
│   │   ├── middleware/         # Express middlewares (auth, rate limits, validation, error handler)
│   │   ├── routes/             # Express API routes
│   │   ├── services/           # Business logic (auth, chat, message, crypto, google, media, membership, turn)
│   │   ├── sockets/            # Socket.io handlers (chat events, presence, WebRTC calls, io singleton)
│   │   ├── utils/              # Utility functions and validators
│   │   ├── app.ts              # Express application setup
│   │   └── server.ts           # HTTP server and Socket.io bootstrap
│   └── package.json            # Server package dependencies
│
├── docs/                       # Detailed documentation
├── .gitignore
└── README.md
```

## Database Schema

The PostgreSQL database schema managed via **Prisma ORM** includes:

- **`User`**: Account credentials, hashed passwords (optional for Google-only accounts), linked Google account ID, verification status, avatar, bio, and timestamps.
- **`Chat`**: Direct (`DIRECT`) or Group (`GROUP`) conversation entities, group title/avatar, creator ID, and last message pointer.
- **`ChatMember`**: Junction table mapping users to chats with join timestamps.
- **`Message`**: Chat messages with support for `TEXT`, `IMAGE`, `VIDEO`, `AUDIO`, `FILE`, and `SYSTEM` message types.
- **`Attachment`**: File metadata (URL, mime type, file name, file size) associated with messages.
- **`MessageReceipt`**: Per-user delivery and read timestamps (`deliveredAt`, `readAt`).
- **`MessageDeletion`**: Soft deletion records per user (`Delete for me` vs `deletedForEveryoneAt`).

## Security

- **Password Storage**: Passwords are saved as one-way Argon2id hashes, protected against brute-force attacks.
- **Google ID Token Verification**: Google sign-in tokens are verified server-side (signature, issuer, expiry, and audience = your client ID) with Google's official library. Only emails Google has verified are accepted, the endpoint only accepts `application/json`, and failed attempts are rate-limited like password logins.
- **Rate Limiting**: API routes are protected by `express-rate-limit` to prevent abuse and DoS attacks.
- **Secure Headers**: Hardened using `helmet` middleware.
- **Input Validation**: Incoming requests and environment variables are validated at runtime using `zod`.
- **Scoped Query-String Tokens**: Query-string JWT authentication (`?token=`) is restricted solely to `GET /api/media/download` for browser-initiated downloads and previews; all other routes require the `Authorization` header or HTTP-only cookie.
- **Signed Cloudinary Uploads**: Media uploads bypass the backend compute pipeline by uploading directly from the client to Cloudinary using short-lived backend signatures.
