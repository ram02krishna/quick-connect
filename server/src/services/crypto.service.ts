import crypto from "crypto";
import { env } from "../config/env.js";

const SALT = "salt-for-db-encryption";
const ALGORITHM = "aes-256-cbc";
const STATIC_IV = Buffer.alloc(16, 0);
const ENCRYPTED_MSG_PATTERN = /^[0-9a-f]{32}:[0-9a-f]+$/i;

function deriveKey(secret: string): Buffer {
  return crypto.scryptSync(secret, SALT, 32);
}

const PRIMARY_SECRET = env.ENCRYPTION_KEY || env.JWT_SECRET;
if (!PRIMARY_SECRET) {
  throw new Error("ENCRYPTION_KEY or JWT_SECRET must be set for database encryption");
}
const KEY = deriveKey(PRIMARY_SECRET);

// Fallback keys allow reading older rows when JWT_SECRET / ENCRYPTION_KEY rotates or differs between envs.
const DECRYPT_KEYS: Buffer[] = [
  KEY,
  ...(env.ENCRYPTION_KEY && env.JWT_SECRET && env.ENCRYPTION_KEY !== env.JWT_SECRET
    ? [deriveKey(env.JWT_SECRET)]
    : []),
  ...(env.LEGACY_ENCRYPTION_KEYS
    ? env.LEGACY_ENCRYPTION_KEYS.split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== PRIMARY_SECRET)
        .map(deriveKey)
    : []),
];

let warnedDecryptFailure = false;
function warnOnceOnDecryptFailure() {
  if (warnedDecryptFailure) return;
  warnedDecryptFailure = true;
  console.warn(
    "[crypto] Failed to decrypt stored message(s). Check that ENCRYPTION_KEY / JWT_SECRET in server/.env matches the secret used when this database was written."
  );
}

export function encryptDeterministic(text: string | null | undefined): string {
  if (!text) return "";
  const cipher = crypto.createCipheriv(ALGORITHM, KEY, STATIC_IV);
  let encrypted = cipher.update(text, "utf8", "base64");
  encrypted += cipher.final("base64");
  return encrypted;
}

export function decryptDeterministic(ciphertext: string | null | undefined): string {
  if (!ciphertext) return "";
  for (const key of DECRYPT_KEYS) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, key, STATIC_IV);
      let decrypted = decipher.update(ciphertext, "base64", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch {
      // try next key
    }
  }
  return ciphertext;
}

// non-deterministic encryption — uses a random IV each time
export function encryptMessage(text: string | null | undefined): string {
  if (!text) return "";
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);
  let encrypted = cipher.update(text, "utf8", "hex");
  encrypted += cipher.final("hex");
  return iv.toString("hex") + ":" + encrypted;
}

export function decryptMessage(ciphertext: string | null | undefined): string {
  if (!ciphertext) return "";
  if (!ENCRYPTED_MSG_PATTERN.test(ciphertext)) {
    return ciphertext;
  }

  const [ivHex, encryptedText] = ciphertext.split(":");
  const iv = Buffer.from(ivHex, "hex");

  for (const key of DECRYPT_KEYS) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      let decrypted = decipher.update(encryptedText, "hex", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch {
      // try next key
    }
  }

  warnOnceOnDecryptFailure();
  return "[Unable to decrypt message — encryption key mismatch]";
}

export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}
