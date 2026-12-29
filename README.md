# QuickConnect

**A real-time messenger with 1-on-1 and group chats, WebRTC voice/video calls, voice notes, file sharing, and presence.**

## Features

- **Messaging** — Real-time 1-on-1 and group chats via Socket.io, delivery/read receipts, typing indicators, virtualized history, forwarding, search, and delete for me/everyone.
- **Voice & Video Calls** — WebRTC 1-on-1 and group calls with floating PiP overlay, mute, camera toggle, volume control, and screen sharing.
- **Media & Voice Notes** — In-browser voice recording with playback speed controls, client-side image compression, direct signed Cloudinary uploads, lightbox preview, and proxied downloads.
- **Auth & Profiles** — JWT auth with HTTP-only cookies, Argon2id hashing, optional Google Sign-In, email OTP verification via Resend/Redis, password reset, user search, and custom profiles.
- **Presence & UI** — Redis-backed online/offline status, dark/light themes, responsive layout, and Radix UI primitives.

## Tech Stack

- **Frontend:** Next.js 15, React 19, TypeScript, Tailwind CSS v4, Zustand, TanStack Query, Socket.io Client, Radix UI, React Virtuoso
- **Backend:** Node.js 20+, Express 5, TypeScript, Socket.io, Prisma ORM 7, PostgreSQL, Upstash Redis, Argon2, Resend, Cloudinary, Zod

## Quick Start

```bash
git clone https://github.com/ram02krishna/quick-connect.git
cd quick-connect
```

**1. Backend**

```bash
cd server
npm install
cp .env.example .env   # fill in your credentials
npm run db:generate && npm run db:push
npm run dev            # http://localhost:5000
```

**2. Frontend**

```bash
cd client
npm install
cp .env.local.example .env.local
npm run dev            # http://localhost:3000
```

## Documentation

- [Architecture & Database Schema](docs/architecture.md) — Project structure, Prisma models, and security notes.
- [Setup & Environment Variables](docs/setup.md) — Full env reference, Google Sign-In setup, troubleshooting, and npm scripts.
- [API & Socket Reference](docs/api.md) — REST endpoints and Socket.io events.

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Commit your changes and push
4. Open a Pull Request

---

Built by [Ramkrishna](https://github.com/ram02krishna)
