import type { CookieOptions, Request, Response } from "express";
import * as authService from "../services/auth.service.js";
import { sendSuccess } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";

const isProd = env.NODE_ENV === "production";

// clearCookie only works when it is given the same attributes the cookie was set with.
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: isProd ? "none" : "strict",
  path: "/",
};

const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function setSessionCookie(res: Response, token: string) {
  res.cookie("token", token, { ...cookieOptions, maxAge: SESSION_MAX_AGE_MS });
}

export async function register(req: Request, res: Response) {
  const { name, username, email, password } = req.body;
  const user = await authService.register({ name, username, email, password });
  return sendSuccess(res, "Account created. Check your email for a verification code.", { user }, 201);
}

export async function login(req: Request, res: Response) {
  const { identifier, password } = req.body;
  const { token, user } = await authService.login({ identifier, password });

  setSessionCookie(res, token);
  return sendSuccess(res, "Logged in successfully", { token, user });
}

/** Sign in OR sign up with a Google ID token ("credential") from Google Identity Services. */
export async function googleAuth(req: Request, res: Response) {
  // Only JSON from our own client (CORS-restricted) — a cross-site HTML form can't send this,
  // which blocks "login CSRF" where an attacker signs a victim's browser into the attacker's account.
  if (!req.is("application/json")) {
    throw new ApiError(415, "Content-Type must be application/json");
  }

  const { token, user, isNewUser } = await authService.loginWithGoogle(req.body.credential);

  setSessionCookie(res, token);
  return sendSuccess(
    res,
    isNewUser ? "Account created with Google" : "Logged in successfully",
    { token, user, isNewUser }
  );
}

export async function logout(_req: Request, res: Response) {
  res.clearCookie("token", cookieOptions);
  return sendSuccess(res, "Logged out successfully");
}

export async function verifyEmail(req: Request, res: Response) {
  await authService.verifyEmail(req.body.userId, req.body.otp);
  return sendSuccess(res, "Email verified successfully");
}

export async function resendVerification(req: Request, res: Response) {
  await authService.resendVerification(req.body.userId);
  return sendSuccess(res, "Verification code sent");
}

export async function forgotPassword(req: Request, res: Response) {
  const identifier = req.body.identifier || req.body.username || req.body.email;
  await authService.forgotPassword(identifier);
  // Never include an account ID or other account-specific state. The response
  // must be identical whether the supplied username/email exists or not.
  return sendSuccess(res, "If an account matches, a reset code is on its way.", {});
}

export async function resetPassword(req: Request, res: Response) {
  const { userId, identifier, otp, newPassword } = req.body;
  await authService.resetPassword(identifier || userId, otp, newPassword);
  return sendSuccess(res, "Password reset successfully");
}

export async function changePassword(req: Request, res: Response) {
  const { currentPassword, newPassword } = req.body;
  await authService.changePassword(req.user!.id, currentPassword, newPassword);
  return sendSuccess(res, "Password changed successfully");
}
