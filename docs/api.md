# API & WebSocket Reference

## REST API Endpoints

### Health
- `GET /` — Service status response (`200 OK`)
- `GET /health` — Health check with uptime and timestamp

### Authentication (`/api/auth`)
- `POST /api/auth/register` — Create a new user account and send verification OTP
- `POST /api/auth/login` — Authenticate with email/username and password
- `POST /api/auth/google` — Sign in or sign up with a Google ID token (`{ credential }`)
- `POST /api/auth/logout` — Clear session and authentication cookies
- `POST /api/auth/verify-email` — Validate email address using 6-digit OTP
- `POST /api/auth/resend-verification` — Resend verification email OTP
- `POST /api/auth/forgot-password` — Request password reset OTP
- `POST /api/auth/reset-password` — Reset password with verified OTP
- `POST /api/auth/change-password` — Change password for authenticated user (Google-only accounts can set a first password without `currentPassword`)

### Chats (`/api/chats`)
- `GET /api/chats` — Retrieve all direct and group conversations for the user
- `POST /api/chats/direct` — Open or find a 1-on-1 direct chat
- `POST /api/chats/group` — Create a new group chat with title, members, and avatar
- `GET /api/chats/:chatId` — Retrieve detailed information and members for a chat
- `PATCH /api/chats/:chatId` — Update group chat metadata (title, photo)
- `DELETE /api/chats/:chatId` — Delete a chat conversation
- `POST /api/chats/:chatId/members` — Add a new member to a group chat
- `DELETE /api/chats/:chatId/members/:userId` — Remove a member from a group chat

### Messages (`/api/messages`)
- `GET /api/messages/:chatId` — Fetch paginated messages for a chat
- `POST /api/messages/:chatId` — Send a text or media message with attachments
- `DELETE /api/messages/:chatId/:messageId` — Delete message (`scope: me` or `scope: everyone`)

### Users (`/api/users`)
- `GET /api/users/me` — Fetch authenticated user profile
- `PATCH /api/users/me` — Update profile name, username, bio, or avatar
- `GET /api/users/search?q={query}` — Search users by username or name

### Media (`/api/media`)
- `GET /api/media/signature` — Generate signed Cloudinary upload credentials
- `PATCH /api/media/avatar` — Update user avatar URL after upload
- `GET /api/media/download?url={url}&name={name}` — Securely proxy and download attachments (also accepts `?token=` for direct browser downloads)

### Calls (`/api/calls`)
- `GET /api/calls/ice-servers` — Return WebRTC STUN/TURN configuration with short-lived credentials when a TURN provider is configured

## WebSocket Events (`Socket.io`)

| Event Name | Direction | Purpose |
| :--- | :--- | :--- |
| `presence:change` | Server → Client | Broadcasts user online/offline status changes |
| `chat:join` | Client → Server | Join chat room channel (`chat:{chatId}`) |
| `chat:leave` | Client → Server | Leave chat room channel |
| `message:new` | Server → Client | Broadcasts newly delivered message to room members |
| `message:deleted-for-everyone` | Server → Client | Notifies room members when a message is deleted for all |
| `message:delivered` | Bidirectional | Syncs delivery receipts for sent messages |
| `message:read` | Bidirectional | Syncs read receipts when conversation is viewed |
| `typing:start` | Bidirectional | Dispatches real-time typing indicators to chat room |
| `typing:stop` | Bidirectional | Stops real-time typing indicator |
| `call:initiate` / `call:incoming` | Bidirectional | 1-on-1 WebRTC call offer and invite |
| `call:accept` / `call:answered` | Bidirectional | 1-on-1 WebRTC answer exchange |
| `call:decline` / `call:hangup` | Bidirectional | Call termination events |
| `call:ice-candidate` | Bidirectional | ICE candidate exchange for WebRTC peer connections |
| `call:initiate-group` | Bidirectional | Broadcast incoming group call alerts to members |
| `call:join-group` / `call:leave-group` | Bidirectional | Multi-user group call participant synchronization |
