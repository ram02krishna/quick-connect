import { Resend } from "resend";
import { env } from "./env.js";

export const resend = new Resend(env.RESEND_API_KEY);

/**
 * Send an email.
 * @example
 *   await sendMail({
 *     to: "user@example.com",
 *     subject: "Verify your email",
 *     html: "<p>Your OTP is <b>123456</b></p>",
 *   });
 */
export async function sendMail({
  to,
  subject,
  html,
  text,
}: {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}) {
  const result = await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    subject,
    html: html || "",
    text,
  });

  // Resend SDK v6 resolves with { data: null, error } instead of rejecting on API errors.
  if (result.error) {
    throw new Error(result.error.message || "Failed to send email via Resend");
  }

  return result;
}
