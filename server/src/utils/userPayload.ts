import { decryptDeterministic } from "../services/crypto.service.js";

/** Columns needed to build the signed-in user's own profile payload. */
export const ownUserSelect = {
  id: true,
  name: true,
  username: true,
  email: true,
  emailVerified: true,
  avatarUrl: true,
  bio: true,
  createdAt: true,
  passwordHash: true,
  googleId: true,
} as const;

interface OwnUserRow {
  id: string;
  name: string;
  username: string;
  email: string;
  emailVerified: boolean;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: Date;
  passwordHash: string | null;
  googleId: string | null;
}

/**
 * Shapes a user row for the person it belongs to: decrypts the email and exposes
 * whether they have a password / a linked Google account — never the hash or Google id itself.
 */
export function toOwnUser(user: OwnUserRow) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    email: decryptDeterministic(user.email),
    emailVerified: user.emailVerified,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    createdAt: user.createdAt,
    hasPassword: Boolean(user.passwordHash),
    hasGoogle: Boolean(user.googleId),
  };
}
