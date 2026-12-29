import crypto from "crypto";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import { prisma } from "../config/prisma.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { encryptDeterministic, decryptDeterministic } from "./crypto.service.js";
import { redis } from "../config/redis.js";
import { sendMail } from "../config/mail.js";
import { verifyGoogleCredential, type GoogleProfile } from "./google.service.js";
import { ownUserSelect, toOwnUser } from "../utils/userPayload.js";

const OTP_TTL_SECONDS = 15 * 60;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;

type OtpPurpose = "verify" | "reset";

const otpKey = (purpose: OtpPurpose, email: string) =>
  purpose === "verify" ? `otp:${email}` : `pwd_reset:${email}`;
const attemptsKey = (purpose: OtpPurpose, email: string) => `otp_attempts:${purpose}:${email}`;
const cooldownKey = (purpose: OtpPurpose, email: string) => `otp_cooldown:${purpose}:${email}`;

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Cryptographically secure 6-digit code (Math.random is predictable). */
function generateOTP(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

/**
 * Emails are stored deterministically encrypted. Accounts created before emails
 * were lower-cased may be stored with their original casing, so lookups try both.
 */
function emailLookupValues(raw: string) {
  const trimmed = raw.trim();
  return [...new Set([encryptDeterministic(trimmed), encryptDeterministic(trimmed.toLowerCase())])];
}

function maskEmail(email: string) {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  const maskedLocal =
    local.length > 2 ? local.slice(0, 2) + "*".repeat(local.length - 2) : "*".repeat(local.length);
  return `${maskedLocal}@${domain}`;
}

function createToken(userId: string, email: string) {
  return jwt.sign({ id: userId, email }, env.JWT_SECRET, { expiresIn: "7d" });
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function otpEmailHtml(heading: string, intro: string, otp: string) {
  return `
    <div style="font-family: -apple-system, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; color: #0e1621;">
      <h2 style="margin: 0 0 12px;">${escapeHtml(heading)}</h2>
      <p style="margin: 0 0 20px; line-height: 1.5;">${escapeHtml(intro)}</p>
      <div style="background: #e8ecf0; padding: 18px; text-align: center; border-radius: 8px; margin: 0 0 20px;">
        <span style="font-size: 30px; font-weight: 700; letter-spacing: 6px;">${otp}</span>
      </div>
      <p style="color: #536170; font-size: 13px; margin: 0;">The code expires in 15 minutes. If you didn't request it, you can ignore this email.</p>
    </div>
  `;
}

/**
 * Generates and emails a one-time code. Throws 429 when called again inside the
 * cooldown window so the endpoint can't be used to spam someone's inbox.
 */
async function issueOtp(purpose: OtpPurpose, email: string) {
  const claimed = await redis.set(cooldownKey(purpose, email), "1", {
    ex: OTP_RESEND_COOLDOWN_SECONDS,
    nx: true,
  });
  if (!claimed) {
    throw new ApiError(429, "Please wait a minute before requesting another code.");
  }

  const otp = generateOTP();
  await Promise.all([
    redis.set(otpKey(purpose, email), otp, { ex: OTP_TTL_SECONDS }),
    redis.del(attemptsKey(purpose, email)),
  ]);

  try {
    await sendMail({
      to: email,
      subject: purpose === "verify" ? "Verify your QuickConnect account" : "Reset your QuickConnect password",
      html:
        purpose === "verify"
          ? otpEmailHtml("Verify your email", "Use this 6-digit code to finish creating your QuickConnect account.", otp)
          : otpEmailHtml("Reset your password", "Use this 6-digit code to choose a new QuickConnect password.", otp),
    });
  } catch (error) {
    // Let the user retry immediately instead of waiting out the cooldown for a mail that never left.
    await redis.del(cooldownKey(purpose, email));
    console.error(`Failed to send ${purpose} email:`, error);
    throw new ApiError(502, "We couldn't send the email right now. Please try again in a moment.");
  }
}

/** Checks a submitted code, enforcing a hard cap on guesses per issued code. */
async function consumeOtp(purpose: OtpPurpose, email: string, submitted: string) {
  const stored = await redis.get<string | number>(otpKey(purpose, email));
  if (stored === null || stored === undefined) {
    throw new ApiError(400, "That code has expired. Please request a new one.");
  }

  const attempts = await redis.incr(attemptsKey(purpose, email));
  if (attempts === 1) await redis.expire(attemptsKey(purpose, email), OTP_TTL_SECONDS);
  if (attempts > OTP_MAX_ATTEMPTS) {
    await redis.del(otpKey(purpose, email));
    throw new ApiError(429, "Too many incorrect attempts. Please request a new code.");
  }

  if (!safeEqual(String(stored), submitted)) {
    const left = OTP_MAX_ATTEMPTS - attempts;
    throw new ApiError(400, left > 0 ? `Incorrect code. ${left} attempt${left === 1 ? "" : "s"} left.` : "Incorrect code.");
  }

  await Promise.all([redis.del(otpKey(purpose, email)), redis.del(attemptsKey(purpose, email))]);
}

// Used to keep login timing similar whether or not the account exists.
let dummyHashPromise: Promise<string> | null = null;
const getDummyHash = () => (dummyHashPromise ??= argon2.hash("quickconnect-timing-pad"));

const publicUserSelect = {
  id: true,
  name: true,
  email: true,
  username: true,
  emailVerified: true,
} as const;

// ─── register / verify ────────────────────────────────────────────────────────

interface RegisterInput {
  name: string;
  username: string;
  email: string;
  password: string;
}

export async function register(input: RegisterInput) {
  const { name, username } = input;
  const email = normalizeEmail(input.email);
  const encryptedEmail = encryptDeterministic(email);
  const passwordHash = await argon2.hash(input.password);

  const existingByEmail = await prisma.user.findFirst({
    where: { email: { in: emailLookupValues(email) } },
  });
  const existingByUsername = await prisma.user.findUnique({ where: { username } });

  if (existingByEmail?.emailVerified) throw new ApiError(409, "This email is already registered");

  // An earlier sign-up that never confirmed its email doesn't own the address,
  // so a fresh sign-up is allowed to take that record over.
  const reclaimable = existingByEmail && !existingByEmail.emailVerified ? existingByEmail : null;

  if (existingByUsername && existingByUsername.id !== reclaimable?.id) {
    throw new ApiError(409, "This username is already taken");
  }

  let user;
  try {
    user = reclaimable
      ? await prisma.user.update({
          where: { id: reclaimable.id },
          data: { name, username, email: encryptedEmail, passwordHash },
          select: publicUserSelect,
        })
      : await prisma.user.create({
          data: { name, username, email: encryptedEmail, passwordHash },
          select: publicUserSelect,
        });
  } catch (error: any) {
    if (error?.code === "P2002") throw new ApiError(409, "That username or email is already in use");
    throw error;
  }

  // The account exists in the DB; now try to send the verification OTP.
  // If Redis or mail is misconfigured, surface the error immediately so it's
  // obvious in logs/response rather than silently losing the email.
  try {
    await issueOtp("verify", email);
  } catch (error) {
    // Re-throw infrastructure errors (Redis down, bad credentials, mail failure)
    // so the developer/ops team sees them clearly.  A 429 cooldown is benign
    // (another tab raced the request) and is not re-thrown.
    if (error instanceof ApiError && error.statusCode === 429) {
      // Cooldown: a code was already issued moments ago — that's fine.
    } else {
      console.error("Registration OTP failed — check Redis/Resend credentials:", (error as Error).message, error);
      throw new ApiError(
        502,
        "Account created but we couldn't send the verification email. Please use 'Resend code' once the service is back."
      );
    }
  }

  return { ...user, email: decryptDeterministic(user.email) };
}

export async function verifyEmail(userId: string, code: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ApiError(404, "Account not found");
  if (user.emailVerified) throw new ApiError(400, "Email is already verified");

  await consumeOtp("verify", decryptDeterministic(user.email), code);
  await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
  return { success: true };
}

export async function resendVerification(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ApiError(404, "Account not found");
  if (user.emailVerified) throw new ApiError(400, "Email is already verified");

  await issueOtp("verify", decryptDeterministic(user.email));
  return { success: true };
}

// ─── login ────────────────────────────────────────────────────────────────────

interface LoginInput {
  identifier: string;
  password: string;
}

export async function login(input: LoginInput) {
  const identifier = input.identifier.trim();

  const user = await prisma.user.findFirst({
    where: { OR: [{ username: identifier }, { email: { in: emailLookupValues(identifier) } }] },
  });

  // Always run one hash verification so timing doesn't reveal whether the account exists.
  const verified = await argon2.verify(user?.passwordHash ?? (await getDummyHash()), input.password);

  if (user && !user.passwordHash) {
    // Created through Google: there is no password to check (and the dummy-hash result above is meaningless).
    throw new ApiError(401, "This account uses Google sign-in. Please continue with Google.", {
      usesGoogle: true,
    });
  }
  if (!user || !verified) throw new ApiError(401, "Invalid credentials");

  const email = decryptDeterministic(user.email);

  if (!user.emailVerified) {
    // Nudge a fresh code out, but never let a cooldown error mask the real message.
    try {
      await issueOtp("verify", email);
    } catch {
      /* cooldown or mail failure — the verify page offers "Resend code" */
    }
    throw new ApiError(403, "Please verify your email before signing in.", {
      requiresVerification: true,
      userId: user.id,
      email: maskEmail(email),
    });
  }

  return {
    token: createToken(user.id, email),
    user: toOwnUser(user),
  };
}

// ─── Google sign-in / sign-up ─────────────────────────────────────────────────

const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "P2002";

/** Turns an email / name into a valid username seed: 3–20 chars of a–z, 0–9, _. */
function usernameSeed(email: string, name: string | null): string {
  const clean = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "") // strip accents: "é" → "e"
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "");

  let seed = clean(email.split("@")[0] ?? "") || clean(name ?? "") || "user";
  seed = seed.slice(0, 20).replace(/_+$/, "");
  if (seed.length < 3) seed = (seed + "user").slice(0, 20);
  return seed;
}

/** First free username: the seed itself, then the seed plus a random number. */
async function pickUsername(seed: string, attempt: number): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const candidate = attempt === 0 && i === 0 ? seed : `${seed}${crypto.randomInt(1000, 100000)}`;
    const taken = await prisma.user.findFirst({
      where: { username: { equals: candidate, mode: "insensitive" } },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
  return `${seed}${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

/** Google serves a 96px picture by default; ask for a sharper one when the URL allows it. */
function googleAvatar(picture: string | null): string | null {
  if (!picture || !picture.startsWith("https://")) return null;
  return picture.replace(/=s\d+-c$/, "=s256-c");
}

/**
 * Finds the account for a verified Google identity, linking or creating it as needed:
 *   1. already linked to this Google account        → that account
 *   2. an account with the same email exists        → link Google to it
 *   3. otherwise                                    → create a new account
 */
async function resolveGoogleUser(profile: GoogleProfile, email: string) {
  // A few attempts cover races (e.g. a double-click creating the same account twice)
  // and the rare random-username collision.
  for (let attempt = 0; attempt < 5; attempt++) {
    const linked = await prisma.user.findUnique({ where: { googleId: profile.sub } });
    if (linked) return { user: linked, isNewUser: false };

    const sameEmail = await prisma.user.findFirst({
      where: { email: { in: emailLookupValues(email) } },
    });

    if (sameEmail) {
      if (sameEmail.googleId && sameEmail.googleId !== profile.sub) {
        throw new ApiError(409, "This email is already linked to a different Google account.");
      }
      try {
        const user = await prisma.user.update({
          where: { id: sameEmail.id },
          data: {
            googleId: profile.sub,
            // Google has just proven the person controls this address.
            emailVerified: true,
            // A password set on a never-verified sign-up came from someone who hadn't proven they own
            // the address (it could be a squatter). Drop it; the real owner can set a new one.
            ...(sameEmail.emailVerified ? {} : { passwordHash: null }),
            ...(!sameEmail.avatarUrl && googleAvatar(profile.picture)
              ? { avatarUrl: googleAvatar(profile.picture) }
              : {}),
          },
        });
        return { user, isNewUser: false };
      } catch (error) {
        if (isUniqueViolation(error)) continue; // raced with another request — look again
        throw error;
      }
    }

    const displayName = (profile.name ?? "").trim().slice(0, 50);
    try {
      const user = await prisma.user.create({
        data: {
          name: displayName.length >= 2 ? displayName : email.split("@")[0].slice(0, 50) || "QuickConnect user",
          username: await pickUsername(usernameSeed(email, profile.name), attempt),
          email: encryptDeterministic(email),
          emailVerified: true,
          passwordHash: null,
          googleId: profile.sub,
          avatarUrl: googleAvatar(profile.picture),
        },
      });
      return { user, isNewUser: true };
    } catch (error) {
      if (isUniqueViolation(error)) continue; // username/email/google id just taken — look again
      throw error;
    }
  }

  throw new ApiError(500, "We couldn't finish signing you in with Google. Please try again.");
}

/** One entry point for both "Sign in with Google" and "Sign up with Google". */
export async function loginWithGoogle(credential: string) {
  const profile = await verifyGoogleCredential(credential);
  const { user, isNewUser } = await resolveGoogleUser(profile, normalizeEmail(profile.email));

  return {
    token: createToken(user.id, decryptDeterministic(user.email)),
    user: toOwnUser(user),
    isNewUser,
  };
}

// ─── password reset ───────────────────────────────────────────────────────────

/**
 * Always answers the same way — whether or not the account exists — so this
 * endpoint can't be used to find out who has an account.
 */
export async function forgotPassword(identifier: string) {
  const trimmed = identifier.trim();
  const user = await prisma.user.findFirst({
    where: { OR: [{ username: trimmed }, { email: { in: emailLookupValues(trimmed) } }] },
  });

  if (!user) return { userId: crypto.randomUUID() };

  try {
    await issueOtp("reset", decryptDeterministic(user.email));
  } catch (error) {
    // Swallow cooldown (429) and mail errors alike so this endpoint never leaks account existence.
    if (!(error instanceof ApiError && error.statusCode === 429)) {
      console.error("Password reset email failed:", error);
    }
  }

  return { userId: user.id };
}

export async function resetPassword(userId: string, otp: string, newPassword: string) {
  const identifier = userId.trim();
  const user = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identifier)
    ? await prisma.user.findUnique({ where: { id: identifier } })
    : await prisma.user.findFirst({
        where: { OR: [{ username: identifier }, { email: { in: emailLookupValues(identifier) } }] },
      });
  if (!user) throw new ApiError(400, "That code has expired. Please request a new one.");

  await consumeOtp("reset", decryptDeterministic(user.email), otp);

  const passwordHash = await argon2.hash(newPassword);
  await prisma.user.update({
    where: { id: user.id },
    // Receiving the code at this address also proves the user owns it.
    data: { passwordHash, emailVerified: true },
  });

  return { success: true };
}

export async function changePassword(userId: string, currentPassword: string | undefined, newPassword: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ApiError(404, "User not found");

  // Accounts created with Google start without a password; they may set their first one here.
  if (user.passwordHash) {
    if (!currentPassword) throw new ApiError(400, "Current password is required");

    const passwordOk = await argon2.verify(user.passwordHash, currentPassword);
    if (!passwordOk) throw new ApiError(400, "Current password is incorrect");

    if (currentPassword === newPassword) {
      throw new ApiError(400, "New password must be different from current password");
    }
  }

  const passwordHash = await argon2.hash(newPassword);
  await prisma.user.update({ where: { id: userId }, data: { passwordHash } });

  return { success: true };
}
