import { toast } from "sonner";
import api from "./api";

export type CallKind = "audio" | "video";

export interface IceConfigResult {
  rtcConfig: RTCConfiguration;
  relayConfigured: boolean;
  source: string;
}

const DEFAULT_STUN_SERVER: RTCIceServer = {
  urls: [
    "stun:stun.l.google.com:19302",
    "stun:stun1.l.google.com:19302",
    "stun:stun.cloudflare.com:3478",
  ],
};

function buildFallbackIceConfig(): IceConfigResult {
  const iceServers: RTCIceServer[] = [DEFAULT_STUN_SERVER];
  let relayConfigured = false;

  const turnUrl = process.env.NEXT_PUBLIC_TURN_URL?.trim();
  if (turnUrl) {
    const urls = turnUrl
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      iceServers.push({
        urls,
        username: process.env.NEXT_PUBLIC_TURN_USERNAME || undefined,
        credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL || undefined,
      });
      relayConfigured = urls.some((u) => /^turns?:/i.test(u));
    }
  }

  return {
    rtcConfig: {
      iceServers,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceCandidatePoolSize: 2,
    },
    relayConfigured,
    source: relayConfigured ? "client-env" : "stun-only",
  };
}

let cachedIce: { expiresAt: number; result: IceConfigResult } | null = null;
let inflightFetch: Promise<IceConfigResult> | null = null;

/**
 * Loads STUN/TURN configuration from the authenticated backend endpoint so TURN
 * credentials stay short-lived and off the public client bundle.
 */
export async function fetchIceConfig(forceRefresh = false): Promise<IceConfigResult> {
  if (!forceRefresh && cachedIce && Date.now() < cachedIce.expiresAt) {
    return cachedIce.result;
  }

  if (inflightFetch) return inflightFetch;

  inflightFetch = (async () => {
    try {
      const res = await api.get("/calls/ice-servers", { timeout: 6000 });
      const data = res.data?.data;
      const servers: RTCIceServer[] =
        Array.isArray(data?.iceServers) && data.iceServers.length > 0
          ? data.iceServers
          : [DEFAULT_STUN_SERVER];

      const relayConfigured = Boolean(data?.relayConfigured);
      const iceTransportPolicy: RTCIceTransportPolicy =
        data?.iceTransportPolicy === "relay" && relayConfigured ? "relay" : "all";

      const ttlSeconds = Number(data?.ttlSeconds);
      const safeTtlMs =
        Number.isFinite(ttlSeconds) && ttlSeconds > 60
          ? Math.min((ttlSeconds - 60) * 1000, 15 * 60 * 1000)
          : 4 * 60 * 1000;

      const result: IceConfigResult = {
        rtcConfig: {
          iceServers: servers,
          iceTransportPolicy,
          bundlePolicy: "max-bundle",
          rtcpMuxPolicy: "require",
          iceCandidatePoolSize: 2,
        },
        relayConfigured,
        source: typeof data?.source === "string" ? data.source : "server",
      };

      cachedIce = { expiresAt: Date.now() + safeTtlMs, result };
      return result;
    } catch (err) {
      console.warn("Could not fetch ICE servers from backend, falling back:", err);
      const fallback = buildFallbackIceConfig();
      // Cache fallback very briefly so the next call retries the backend soon.
      cachedIce = { expiresAt: Date.now() + 15_000, result: fallback };
      return fallback;
    } finally {
      inflightFetch = null;
    }
  })();

  return inflightFetch;
}

/** Returns cached ICE config synchronously, or STUN/env fallback if not fetched yet. */
export function getCachedIceConfig(): IceConfigResult {
  if (cachedIce && Date.now() < cachedIce.expiresAt) return cachedIce.result;
  return buildFallbackIceConfig();
}

export function clearIceConfigCache() {
  cachedIce = null;
}

/** Finds the video RTCRtpSender even if its current track is null (e.g. camera stopped). */
export function getVideoSender(pc: RTCPeerConnection): RTCRtpSender | undefined {
  const byTrack = pc.getSenders().find((s) => s.track?.kind === "video");
  if (byTrack) return byTrack;
  return pc
    .getTransceivers()
    .find(
      (t) =>
        t.sender.track?.kind === "video" ||
        t.receiver.track?.kind === "video"
    )?.sender;
}

/** Inspects WebRTC stats to determine whether media is flowing directly or via TURN relay. */
export async function inspectConnectionPath(
  pc: RTCPeerConnection
): Promise<"direct" | "relay" | null> {
  try {
    const stats = await pc.getStats();
    type CandidatePairStats = {
      type: string;
      state?: string;
      nominated?: boolean;
      localCandidateId?: string;
      remoteCandidateId?: string;
    };
    const reports = Array.from(stats.values());
    let selectedPair: CandidatePairStats | null = null;

    for (const report of reports) {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        selectedPair = (stats.get(report.selectedCandidatePairId) as CandidatePairStats | undefined) ?? null;
      }
    }

    if (!selectedPair) {
      for (const report of reports) {
        const pair = report as CandidatePairStats;
        if (pair.type === "candidate-pair" && pair.state === "succeeded" && pair.nominated) {
          selectedPair = pair;
        }
      }
    }

    if (!selectedPair?.localCandidateId || !selectedPair?.remoteCandidateId) return null;

    const local = stats.get(selectedPair.localCandidateId) as { candidateType?: string } | undefined;
    const remote = stats.get(selectedPair.remoteCandidateId) as { candidateType?: string } | undefined;
    if (local?.candidateType === "relay" || remote?.candidateType === "relay") {
      return "relay";
    }
    if (local?.candidateType || remote?.candidateType) {
      return "direct";
    }
    return null;
  } catch {
    return null;
  }
}

export async function getCallMediaStream(
  type: CallKind
): Promise<{ stream: MediaStream; actualType: CallKind; hasVideoTrack: boolean }> {
  const audio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  const video: MediaTrackConstraints = {
    width: { ideal: 1280, max: 1920 },
    height: { ideal: 720, max: 1080 },
    frameRate: { ideal: 30, max: 30 },
    facingMode: "user",
  };

  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Calls need a secure (HTTPS) connection and a supported browser.");
  }

  const md = navigator.mediaDevices;

  const getErrorName = (err: unknown): string | undefined =>
    typeof err === "object" && err !== null && "name" in err && typeof (err as { name?: unknown }).name === "string"
      ? (err as { name: string }).name
      : undefined;

  const friendlyAudioError = (err: unknown) => {
    const name = getErrorName(err);
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return new Error("No microphone found. Connect one and try again.");
    }
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      return new Error("Microphone permission denied. Allow access in your browser settings.");
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return new Error("Your microphone is being used by another app.");
    }
    return err instanceof Error ? err : new Error("Could not access the microphone.");
  };

  const audioOnly = async () => {
    try {
      const stream = await md.getUserMedia({ audio, video: false });
      return { stream, actualType: "audio" as CallKind, hasVideoTrack: false };
    } catch (err) {
      throw friendlyAudioError(err);
    }
  };

  if (type === "audio") {
    return audioOnly();
  }

  try {
    const stream = await md.getUserMedia({ audio, video });
    return { stream, actualType: "video", hasVideoTrack: stream.getVideoTracks().length > 0 };
  } catch (err: unknown) {
    const name = getErrorName(err);
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      // If the user blocked only the camera (or blocked both), check if audio works.
      throw new Error("Camera or microphone permission denied. Allow access in your browser settings.");
    }
    if (name === "OverconstrainedError" || name === "TypeError") {
      try {
        const stream = await md.getUserMedia({ audio, video: true });
        return { stream, actualType: "video", hasVideoTrack: stream.getVideoTracks().length > 0 };
      } catch {
        // fall through to audio only
      }
    }
    if (
      name === "NotFoundError" ||
      name === "DevicesNotFoundError" ||
      name === "OverconstrainedError" ||
      name === "NotReadableError" ||
      name === "TrackStartError" ||
      name === "TypeError"
    ) {
      toast.warning("Camera unavailable — continuing with audio only.");
      return audioOnly();
    }
    throw err;
  }
}
