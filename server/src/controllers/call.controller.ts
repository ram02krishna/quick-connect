import type { Request, Response } from "express";
import { getIceServerConfig } from "../services/turn.service.js";
import { sendSuccess } from "../utils/ApiResponse.js";

/**
 * Returns WebRTC STUN/TURN configuration with short-lived credentials (when configured).
 * Marked `no-store` so ephemeral credentials are never cached by intermediaries.
 */
export async function getIceServers(req: Request, res: Response) {
  const config = await getIceServerConfig(req.user!.id);
  res.setHeader("Cache-Control", "no-store, private");
  sendSuccess(res, "ICE servers fetched", { ...config });
}
