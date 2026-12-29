import { create } from "zustand";
import { toast } from "sonner";
import { useSocketStore } from "./useSocketStore";
import { useAuthStore } from "./useAuthStore";
import { useChatStore } from "./useChatStore";
import { getAudioContext } from "@lib/sound";
import {
  fetchIceConfig,
  getCallMediaStream,
  getVideoSender,
  inspectConnectionPath,
  type CallKind,
} from "@lib/webrtc";

interface CallPartner {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export type CallState =
  | "idle"
  | "incoming"
  | "outgoing"
  | "connecting"
  | "connected"
  | "reconnecting";

interface CallStoreState {
  callState: CallState;
  callType: CallKind;
  isGroupCall: boolean;
  activeCallId: string | null;

  // 1-to-1
  partner: CallPartner | null;
  remoteStream: MediaStream | null;
  peerConnection: RTCPeerConnection | null;

  // group (mesh)
  groupChatId: string | null;
  groupChatTitle: string | null;
  peerConnections: Record<string, RTCPeerConnection>;
  remoteStreams: Record<string, MediaStream>;
  participants: Record<string, CallPartner>;

  localStream: MediaStream | null;
  hasLocalVideo: boolean;
  hasRemoteVideo: boolean;
  isMuted: boolean;
  isCameraOff: boolean;
  isScreenSharing: boolean;
  isMinimized: boolean;
  audioBlocked: boolean;
  peerReconnecting: boolean;
  connectionPath: "direct" | "relay" | null;
  relayConfigured: boolean | null;
  statusMessage: string | null;
  /** Ringtone loudness (0–1). */
  ringVolume: number;
  /** Loudness of the other person's voice (0–1). Independent from the ringtone. */
  callVolume: number;

  initiateCall: (targetUserId: string, targetName: string, targetAvatar: string | null, type: CallKind) => Promise<void>;
  receiveCall: (payload: {
    callId?: string;
    fromUserId: string;
    fromUserName: string;
    fromUserAvatar: string | null;
    sdp: RTCSessionDescriptionInit;
    callType: CallKind;
  }) => void;
  acceptCall: () => Promise<void>;
  declineCall: () => void;
  endCall: () => void;
  handleAnswer: (fromUserId: string, sdp: RTCSessionDescriptionInit, callId?: string) => void;
  handlePeerDeclined: (fromUserId: string, reason?: string, callId?: string) => void;
  handlePeerEnded: (fromUserId: string, callId?: string) => void;
  handlePeerUnavailable: (targetUserId: string, callId?: string) => void;
  handleCallHandled: (payload: { callId?: string; action?: string }) => void;
  handlePeerReconnecting: (payload: { callId?: string; chatId?: string; fromUserId: string }) => void;
  handlePeerReconnected: (payload: { callId?: string; chatId?: string; fromUserId: string }) => void;
  handleSocketConnected: () => void;
  handleSocketDisconnected: () => void;
  handleSyncState: (payload: { kind: "idle" | "direct" | "group"; callId?: string; chatId?: string }) => void;

  initiateGroupCall: (chatId: string, chatTitle: string, type: CallKind) => Promise<void>;
  receiveGroupCall: (payload: {
    chatId: string;
    chatTitle: string;
    chatAvatar: string | null;
    fromUserId: string;
    fromUserName: string;
    fromUserAvatar: string | null;
    callType: CallKind;
  }) => void;
  acceptGroupCall: () => Promise<void>;
  respondToGroupCall: (status: "accepted" | "declined") => void;
  handleParticipantJoined: (chatId: string, userId: string) => Promise<void>;
  handleParticipantLeft: (chatId: string, userId: string) => void;
  handleOffer: (fromUserId: string, sdp: RTCSessionDescriptionInit, callType?: CallKind, callId?: string, iceRestart?: boolean) => Promise<void>;
  handleAnswerSignal: (fromUserId: string, sdp: RTCSessionDescriptionInit, callId?: string) => Promise<void>;
  handleGroupEnded: (chatId: string) => void;

  toggleMute: () => void;
  toggleCamera: () => void;
  toggleScreenShare: () => Promise<void>;
  handleIceCandidate: (candidate: RTCIceCandidateInit, fromUserId?: string, callId?: string) => void;
  setAudioBlocked: (blocked: boolean) => void;
  resetCallStore: () => void;
  setRingVolume: (volume: number) => void;
  setCallVolume: (volume: number) => void;
  setIsMinimized: (isMinimized: boolean) => void;
}

// ─── ringtone ────────────────────────────────────────────────────────────────

let ringGain: GainNode | null = null;
let ringInterval: ReturnType<typeof setInterval> | null = null;

const comfortGain = (vol: number) => Math.pow(Math.max(0, Math.min(1, vol)), 1.2) * 0.25;

function readStoredVolume(key: string, fallback: number) {
  if (typeof window === "undefined") return fallback;
  try {
    const parsed = parseFloat(localStorage.getItem(key) ?? "");
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 1) return Math.round(parsed * 100) / 100;
  } catch { /* storage unavailable */ }
  return fallback;
}

function startRingtone(type: "dial" | "ring") {
  stopRingtone();
  const audio = getAudioContext();
  if (!audio) return;

  ringGain = audio.createGain();
  ringGain.gain.value = comfortGain(useCallStore.getState().ringVolume);
  ringGain.connect(audio.destination);

  const beep = () => {
    if (!ringGain) return;
    const now = audio.currentTime;
    if (type === "dial") {
      for (const freq of [440, 480]) {
        const osc = audio.createOscillator();
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(ringGain);
        osc.start(now);
        osc.stop(now + 1.5);
      }
    } else {
      [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
        const osc = audio.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + i * 0.15);
        osc.connect(ringGain!);
        osc.start(now + i * 0.15);
        osc.stop(now + i * 0.15 + 0.3);
      });
    }
  };

  beep();
  ringInterval = setInterval(beep, type === "dial" ? 4000 : 2500);
}

function stopRingtone() {
  if (ringInterval) clearInterval(ringInterval);
  ringInterval = null;
  try { ringGain?.disconnect(); } catch { /* already disconnected */ }
  ringGain = null;
}

// ─── WebRTC constants ────────────────────────────────────────────────────────

const RING_TIMEOUT_MS = 45_000;
const CONNECT_TIMEOUT_MS = 30_000;
const ICE_DISCONNECT_GRACE_MS = 3_500;
const NETWORK_CHANGE_DEBOUNCE_MS = 800;
const MAX_ICE_RESTARTS = 3;
const ICE_RESTART_BACKOFF_MS = [0, 2_500, 6_000];

const emit = (event: string, payload?: unknown) => {
  const socket = useSocketStore.getState().socket;
  if (socket?.connected) {
    socket.emit(event, payload);
    return true;
  }
  return false;
};

function generateCallId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `call-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPolitePeer(remoteUserId: string): boolean {
  const myId = useAuthStore.getState().user?.id ?? "";
  return myId < remoteUserId;
}

function detachPeerHandlers(pc: RTCPeerConnection) {
  pc.onicecandidate = null;
  pc.ontrack = null;
  pc.onconnectionstatechange = null;
  pc.oniceconnectionstatechange = null;
  pc.onnegotiationneeded = null;
}

// Helper prevents TypeScript from narrowing `signalingState` across `await` boundaries
// where another call path may have closed the peer connection concurrently.
function isPeerClosed(pc: RTCPeerConnection): boolean {
  return pc.signalingState === "closed";
}

// Plain-object serializers ensure WebRTC objects whose fields are prototype getters
// (e.g. older Safari / mobile WebViews) never serialize as `{}` over Socket.IO.
function serializeSdp(desc: RTCSessionDescriptionInit): { type: RTCSdpType; sdp?: string } {
  return { type: desc.type!, sdp: desc.sdp };
}

function serializeCandidate(candidate: RTCIceCandidate): RTCIceCandidateInit {
  if (typeof candidate.toJSON === "function") return candidate.toJSON();
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment,
  };
}

function hasLiveVideo(stream: MediaStream | null): boolean {
  return Boolean(stream?.getVideoTracks().some((t) => t.readyState === "live"));
}

function formatConnectionFailureMessage(relayConfigured: boolean | null): string {
  if (relayConfigured === false) {
    return "Couldn't establish a direct connection across these networks. Configure a TURN relay server on the backend for cross-network calls.";
  }
  return "Couldn't maintain the call connection. Please check your internet connection and try again.";
}

export const useCallStore = create<CallStoreState>((set, get) => {
  // Imperative connection tracking (kept outside Zustand state so it never causes spurious re-renders).
  let pendingCandidates: RTCIceCandidateInit[] = [];
  let pendingGroupCandidates: Record<string, RTCIceCandidateInit[]> = {};
  let pendingOffer: RTCSessionDescriptionInit | null = null;
  let directRemoteReady = false;
  let directMakingOffer = false;
  let directPendingIceRestart = false;
  let directRestartAttempts = 0;
  let directDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let directRestartTimer: ReturnType<typeof setTimeout> | null = null;
  let directFallbackStream: MediaStream | null = null;

  const groupRemoteReady: Record<string, boolean> = {};
  const groupMakingOffer: Record<string, boolean> = {};
  const groupRestartAttempts: Record<string, number> = {};
  const groupPendingRestart: Record<string, boolean> = {};
  const groupDisconnectTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  const groupRestartTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  const groupFallbackStreams: Record<string, MediaStream> = {};

  let ringTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let networkDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let listenersAttached = false;
  let lastNetworkType: string | undefined;
  let session = 0;

  const clearTimer = (t: ReturnType<typeof setTimeout> | null) => {
    if (t) clearTimeout(t);
    return null;
  };

  const clearRingTimer = () => {
    ringTimer = clearTimer(ringTimer);
  };

  const clearConnectTimer = () => {
    connectTimer = clearTimer(connectTimer);
  };

  const clearDirectTimers = () => {
    directDisconnectTimer = clearTimer(directDisconnectTimer);
    directRestartTimer = clearTimer(directRestartTimer);
  };

  const clearGroupTimers = (userId?: string) => {
    if (userId) {
      if (groupDisconnectTimers[userId]) {
        clearTimeout(groupDisconnectTimers[userId]);
        delete groupDisconnectTimers[userId];
      }
      if (groupRestartTimers[userId]) {
        clearTimeout(groupRestartTimers[userId]);
        delete groupRestartTimers[userId];
      }
      return;
    }
    for (const id of Object.keys(groupDisconnectTimers)) {
      clearTimeout(groupDisconnectTimers[id]);
      delete groupDisconnectTimers[id];
    }
    for (const id of Object.keys(groupRestartTimers)) {
      clearTimeout(groupRestartTimers[id]);
      delete groupRestartTimers[id];
    }
  };

  const armRingTimer = (onTimeout: () => void) => {
    clearRingTimer();
    ringTimer = setTimeout(onTimeout, RING_TIMEOUT_MS);
  };

  const armConnectTimer = (mine: number) => {
    clearConnectTimer();
    connectTimer = setTimeout(() => {
      if (mine !== session) return;
      const state = get().callState;
      if (state === "connecting" || state === "reconnecting") {
        toast.error(formatConnectionFailureMessage(get().relayConfigured));
        get().endCall();
      }
    }, CONNECT_TIMEOUT_MS);
  };

  const getConnectionInfo = () => {
    if (typeof navigator === "undefined") return undefined;
    return (navigator as Navigator & {
      connection?: EventTarget & { type?: string; effectiveType?: string };
    }).connection;
  };

  const onNetworkOnline = () => {
    if (get().callState === "idle" || get().callState === "incoming") return;
    networkDebounceTimer = clearTimer(networkDebounceTimer);
    networkDebounceTimer = setTimeout(() => {
      if (get().callState === "idle") return;
      triggerAllIceRestarts("network-restored");
    }, NETWORK_CHANGE_DEBOUNCE_MS);
  };

  const onNetworkOffline = () => {
    if (get().callState === "connected" || get().callState === "connecting") {
      set({ callState: "reconnecting", statusMessage: "No internet connection — waiting to reconnect…" });
    }
  };

  const onConnectionChange = () => {
    const info = getConnectionInfo();
    const signature = `${info?.type ?? ""}:${info?.effectiveType ?? ""}`;
    if (signature === lastNetworkType) return;
    lastNetworkType = signature;
    if (get().callState === "idle" || get().callState === "incoming") return;

    networkDebounceTimer = clearTimer(networkDebounceTimer);
    networkDebounceTimer = setTimeout(() => {
      if (get().callState === "idle") return;
      triggerAllIceRestarts("network-changed");
    }, NETWORK_CHANGE_DEBOUNCE_MS);
  };

  const onBeforeUnload = () => {
    const { callState, partner, isGroupCall, groupChatId, activeCallId } = get();
    if (callState === "idle") return;
    if (isGroupCall && groupChatId) {
      emit(callState === "outgoing" ? "call:end-group" : "call:leave-group", { chatId: groupChatId });
    } else if (partner) {
      emit(callState === "incoming" ? "call:decline" : "call:hangup", {
        targetUserId: partner.id,
        callId: activeCallId ?? undefined,
      });
    }
  };

  const attachNetworkListeners = () => {
    if (typeof window === "undefined" || listenersAttached) return;
    listenersAttached = true;
    const info = getConnectionInfo();
    lastNetworkType = `${info?.type ?? ""}:${info?.effectiveType ?? ""}`;
    window.addEventListener("online", onNetworkOnline);
    window.addEventListener("offline", onNetworkOffline);
    window.addEventListener("beforeunload", onBeforeUnload);
    info?.addEventListener("change", onConnectionChange);
  };

  const detachNetworkListeners = () => {
    if (typeof window === "undefined" || !listenersAttached) return;
    listenersAttached = false;
    window.removeEventListener("online", onNetworkOnline);
    window.removeEventListener("offline", onNetworkOffline);
    window.removeEventListener("beforeunload", onBeforeUnload);
    getConnectionInfo()?.removeEventListener("change", onConnectionChange);
    networkDebounceTimer = clearTimer(networkDebounceTimer);
  };

  const safeAddCandidate = (pc: RTCPeerConnection, candidate: RTCIceCandidateInit) => {
    if (pc.signalingState === "closed") return;
    void pc
      .addIceCandidate(new RTCIceCandidate(candidate))
      .catch((err) => {
        // Ignore harmless errors for empty/late candidates during teardown or ICE restart.
        if (pc.signalingState !== "closed") {
          console.warn("ICE candidate rejected:", err);
        }
      });
  };

  const flushCandidates = (pc: RTCPeerConnection, list: RTCIceCandidateInit[]) => {
    if (list.length === 0 || pc.signalingState === "closed") return;
    const copy = list.splice(0);
    copy.forEach((c) => safeAddCandidate(pc, c));
  };

  const resolveStreamFromTrackEvent = (
    e: RTCTrackEvent,
    fallback: MediaStream | null
  ): { stream: MediaStream; nextFallback: MediaStream | null } => {
    if (e.streams?.[0]) {
      return { stream: e.streams[0], nextFallback: fallback };
    }
    const stream = fallback ?? new MediaStream();
    if (!stream.getTracks().some((t) => t.id === e.track.id)) {
      stream.addTrack(e.track);
    }
    return { stream, nextFallback: stream };
  };

  const updateConnectionDiagnostics = async (pc: RTCPeerConnection, mine: number) => {
    const path = await inspectConnectionPath(pc);
    if (mine === session && path) {
      set({ connectionPath: path });
    }
  };

  const triggerDirectIceRestart = async (reason: string) => {
    const { peerConnection, partner, activeCallId, callState, callType } = get();
    if (!peerConnection || !partner || peerConnection.signalingState === "closed") return;
    if (callState === "idle" || callState === "incoming" || callState === "outgoing") return;

    if (!useSocketStore.getState().isConnected) {
      directPendingIceRestart = true;
      set({ callState: "reconnecting", statusMessage: "Reconnecting signaling…" });
      return;
    }

    if (directMakingOffer) {
      directPendingIceRestart = true;
      return;
    }

    if (directRestartAttempts >= MAX_ICE_RESTARTS) {
      toast.error(formatConnectionFailureMessage(get().relayConfigured));
      get().endCall();
      return;
    }

    const attempt = directRestartAttempts++;
    const mine = session;
    directPendingIceRestart = false;

    console.info(`[WebRTC] ICE restart #${attempt + 1} (${reason})`);
    set({ callState: "reconnecting", statusMessage: "Reconnecting call…" });

    try {
      directMakingOffer = true;
      // Refresh TURN credentials on restart in case the previous ephemeral token expired.
      if (attempt > 0) {
        try {
          const fresh = await fetchIceConfig(true);
          if (mine !== session || isPeerClosed(peerConnection)) return;
          peerConnection.setConfiguration(fresh.rtcConfig);
          set({ relayConfigured: fresh.relayConfigured });
        } catch { /* keep existing config */ }
      }

      if (typeof peerConnection.restartIce === "function") {
        peerConnection.restartIce();
      }

      const offer = await peerConnection.createOffer({ iceRestart: true });
      if (mine !== session || isPeerClosed(peerConnection)) return;
      await peerConnection.setLocalDescription(offer);
      if (mine !== session) return;

      const sent = emit("call:offer", {
        targetUserId: partner.id,
        callId: activeCallId ?? undefined,
        sdp: serializeSdp(peerConnection.localDescription ?? offer),
        callType,
        iceRestart: true,
      });

      if (!sent) {
        directPendingIceRestart = true;
      }
    } catch (err) {
      console.warn("ICE restart failed:", err);
      if (mine !== session) return;
      if (directRestartAttempts < MAX_ICE_RESTARTS) {
        const delay = ICE_RESTART_BACKOFF_MS[Math.min(directRestartAttempts, ICE_RESTART_BACKOFF_MS.length - 1)];
        directRestartTimer = clearTimer(directRestartTimer);
        directRestartTimer = setTimeout(() => void triggerDirectIceRestart("retry"), delay);
      } else {
        toast.error(formatConnectionFailureMessage(get().relayConfigured));
        get().endCall();
      }
    } finally {
      directMakingOffer = false;
      if (directPendingIceRestart && get().callState !== "idle" && !get().isGroupCall) {
        directPendingIceRestart = false;
        void triggerDirectIceRestart("pending-restart");
      }
    }
  };

  const triggerGroupIceRestart = async (userId: string, reason: string) => {
    const pc = get().peerConnections[userId];
    if (!pc || pc.signalingState === "closed" || !get().isGroupCall) return;

    if (!useSocketStore.getState().isConnected) {
      groupPendingRestart[userId] = true;
      return;
    }

    if (groupMakingOffer[userId]) {
      groupPendingRestart[userId] = true;
      return;
    }

    const attempts = groupRestartAttempts[userId] ?? 0;
    if (attempts >= MAX_ICE_RESTARTS) {
      toast.error(`Lost connection with ${get().participants[userId]?.name ?? "a participant"}.`);
      return;
    }

    groupRestartAttempts[userId] = attempts + 1;
    groupPendingRestart[userId] = false;
    const mine = session;

    console.info(`[WebRTC] Group ICE restart #${attempts + 1} for ${userId} (${reason})`);

    try {
      groupMakingOffer[userId] = true;
      if (typeof pc.restartIce === "function") pc.restartIce();
      const offer = await pc.createOffer({ iceRestart: true });
      if (mine !== session || isPeerClosed(pc)) return;
      await pc.setLocalDescription(offer);
      emit("call:offer", {
        targetUserId: userId,
        sdp: serializeSdp(pc.localDescription ?? offer),
        callType: get().callType,
        iceRestart: true,
      });
    } catch (err) {
      console.warn(`Group ICE restart failed for ${userId}:`, err);
    } finally {
      groupMakingOffer[userId] = false;
      if (groupPendingRestart[userId] && get().isGroupCall && get().peerConnections[userId]) {
        groupPendingRestart[userId] = false;
        void triggerGroupIceRestart(userId, "pending-restart");
      }
    }
  };

  const triggerAllIceRestarts = (reason: string) => {
    const { isGroupCall, peerConnection, peerConnections } = get();
    if (isGroupCall) {
      Object.keys(peerConnections).forEach((uid) => {
        const pc = peerConnections[uid];
        if (
          reason === "network-changed" ||
          reason === "network-restored" ||
          pc.iceConnectionState === "disconnected" ||
          pc.iceConnectionState === "failed" ||
          pc.connectionState === "disconnected" ||
          pc.connectionState === "failed"
        ) {
          void triggerGroupIceRestart(uid, reason);
        }
      });
      return;
    }

    if (peerConnection) {
      if (
        reason === "network-changed" ||
        reason === "network-restored" ||
        peerConnection.iceConnectionState === "disconnected" ||
        peerConnection.iceConnectionState === "failed" ||
        peerConnection.connectionState === "disconnected" ||
        peerConnection.connectionState === "failed"
      ) {
        void triggerDirectIceRestart(reason);
      }
    }
  };

  const bindDirectConnectionHandlers = (pc: RTCPeerConnection, mine: number) => {
    const handleConnected = () => {
      if (mine !== session) return;
      clearDirectTimers();
      clearConnectTimer();
      directRestartAttempts = 0;
      directPendingIceRestart = false;
      if (get().callState !== "connected" || get().statusMessage !== null) {
        set({ callState: "connected", statusMessage: null, peerReconnecting: false });
      }
      void updateConnectionDiagnostics(pc, mine);
    };

    const handleDisconnected = () => {
      if (mine !== session) return;
      const state = get().callState;
      if (state === "idle" || state === "incoming" || state === "outgoing") return;
      set({ callState: "reconnecting", statusMessage: "Connection interrupted — reconnecting…" });

      if (!directDisconnectTimer) {
        directDisconnectTimer = setTimeout(() => {
          directDisconnectTimer = null;
          if (mine !== session) return;
          if (
            pc.connectionState === "disconnected" ||
            pc.connectionState === "failed" ||
            pc.iceConnectionState === "disconnected" ||
            pc.iceConnectionState === "failed"
          ) {
            void triggerDirectIceRestart("ice-disconnected-timeout");
          }
        }, ICE_DISCONNECT_GRACE_MS);
      }
    };

    const handleFailed = () => {
      if (mine !== session) return;
      directDisconnectTimer = clearTimer(directDisconnectTimer);
      if (directRestartAttempts < MAX_ICE_RESTARTS) {
        const delay = ICE_RESTART_BACKOFF_MS[Math.min(directRestartAttempts, ICE_RESTART_BACKOFF_MS.length - 1)];
        directRestartTimer = clearTimer(directRestartTimer);
        directRestartTimer = setTimeout(() => {
          if (mine === session) void triggerDirectIceRestart("ice-failed");
        }, delay);
      } else {
        toast.error(formatConnectionFailureMessage(get().relayConfigured));
        get().endCall();
      }
    };

    pc.ontrack = (e) => {
      if (mine !== session) return;
      const { stream, nextFallback } = resolveStreamFromTrackEvent(e, directFallbackStream);
      directFallbackStream = nextFallback;

      if (e.track.kind === "video") {
        set({ hasRemoteVideo: true });
        e.track.onended = () => {
          if (mine === session) set({ hasRemoteVideo: hasLiveVideo(get().remoteStream) });
        };
        e.track.onunmute = () => {
          if (mine === session) set({ hasRemoteVideo: true });
        };
      }
      set({ remoteStream: stream });
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") handleConnected();
      else if (s === "disconnected") handleDisconnected();
      else if (s === "failed") handleFailed();
    };

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === "connected" || s === "completed") handleConnected();
      else if (s === "disconnected") handleDisconnected();
      else if (s === "failed") handleFailed();
    };
  };

  const closeEverything = () => {
    const { localStream, remoteStream, peerConnection, peerConnections, remoteStreams } = get();
    localStream?.getTracks().forEach((t) => t.stop());
    remoteStream?.getTracks().forEach((t) => t.stop());
    Object.values(remoteStreams).forEach((s) => s.getTracks().forEach((t) => t.stop()));

    if (peerConnection) {
      detachPeerHandlers(peerConnection);
      try { peerConnection.close(); } catch { /* ignore */ }
    }
    Object.values(peerConnections).forEach((pc) => {
      detachPeerHandlers(pc);
      try { pc.close(); } catch { /* ignore */ }
    });

    stopRingtone();
    clearRingTimer();
    clearConnectTimer();
    clearDirectTimers();
    clearGroupTimers();
    detachNetworkListeners();

    pendingCandidates = [];
    pendingGroupCandidates = {};
    pendingOffer = null;
    directRemoteReady = false;
    directMakingOffer = false;
    directPendingIceRestart = false;
    directRestartAttempts = 0;
    directFallbackStream = null;

    for (const k of Object.keys(groupRemoteReady)) delete groupRemoteReady[k];
    for (const k of Object.keys(groupMakingOffer)) delete groupMakingOffer[k];
    for (const k of Object.keys(groupRestartAttempts)) delete groupRestartAttempts[k];
    for (const k of Object.keys(groupPendingRestart)) delete groupPendingRestart[k];
    for (const k of Object.keys(groupFallbackStreams)) delete groupFallbackStreams[k];
  };

  const participantInfo = (chatId: string | null, userId: string): CallPartner => {
    const chat = chatId ? useChatStore.getState().chats.find((c) => c.id === chatId) : null;
    const member = chat?.members?.find((m) => m.userId === userId);
    return {
      id: userId,
      name: member?.user?.name || "Participant",
      avatarUrl: member?.user?.avatarUrl || null,
    };
  };

  const createGroupPeer = (userId: string, rtcConfig: RTCConfiguration, mine: number) => {
    const existing = get().peerConnections[userId];
    if (existing) {
      detachPeerHandlers(existing);
      try { existing.close(); } catch { /* ignore */ }
    }
    clearGroupTimers(userId);
    groupRemoteReady[userId] = false;
    groupMakingOffer[userId] = false;
    groupRestartAttempts[userId] = 0;
    groupPendingRestart[userId] = false;
    delete groupFallbackStreams[userId];

    const pc = new RTCPeerConnection(rtcConfig);
    const { localStream } = get();
    localStream?.getTracks().forEach((track) => pc.addTrack(track, localStream));

    pc.onicecandidate = (e) => {
      if (e.candidate && mine === session) {
        emit("call:ice-candidate", { targetUserId: userId, candidate: serializeCandidate(e.candidate) });
      }
    };

    pc.ontrack = (e) => {
      if (mine !== session) return;
      const { stream, nextFallback } = resolveStreamFromTrackEvent(e, groupFallbackStreams[userId] ?? null);
      if (nextFallback) groupFallbackStreams[userId] = nextFallback;
      if (e.track.kind === "video") set({ hasRemoteVideo: true });
      set((s) => ({ remoteStreams: { ...s.remoteStreams, [userId]: stream } }));
    };

    const onPeerConnected = () => {
      if (mine !== session) return;
      clearGroupTimers(userId);
      clearConnectTimer();
      groupRestartAttempts[userId] = 0;
      groupPendingRestart[userId] = false;
      if (get().callState !== "connected") {
        set({ callState: "connected", statusMessage: null, peerReconnecting: false });
      }
      void updateConnectionDiagnostics(pc, mine);
    };

    const onPeerDisconnected = () => {
      if (mine !== session) return;
      if (!groupDisconnectTimers[userId]) {
        groupDisconnectTimers[userId] = setTimeout(() => {
          delete groupDisconnectTimers[userId];
          if (mine !== session) return;
          if (
            pc.connectionState === "disconnected" ||
            pc.connectionState === "failed" ||
            pc.iceConnectionState === "disconnected" ||
            pc.iceConnectionState === "failed"
          ) {
            void triggerGroupIceRestart(userId, "group-ice-disconnected");
          }
        }, ICE_DISCONNECT_GRACE_MS);
      }
    };

    const onPeerFailed = () => {
      if (mine !== session) return;
      clearGroupTimers(userId);
      const attempts = groupRestartAttempts[userId] ?? 0;
      if (attempts < MAX_ICE_RESTARTS) {
        const delay = ICE_RESTART_BACKOFF_MS[Math.min(attempts, ICE_RESTART_BACKOFF_MS.length - 1)];
        groupRestartTimers[userId] = setTimeout(() => {
          delete groupRestartTimers[userId];
          if (mine === session) void triggerGroupIceRestart(userId, "group-ice-failed");
        }, delay);
      } else {
        toast.error(`Lost connection with ${get().participants[userId]?.name ?? "a participant"}.`);
      }
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") onPeerConnected();
      else if (s === "disconnected") onPeerDisconnected();
      else if (s === "failed") onPeerFailed();
    };

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === "connected" || s === "completed") onPeerConnected();
      else if (s === "disconnected") onPeerDisconnected();
      else if (s === "failed") onPeerFailed();
    };

    set((s) => ({ peerConnections: { ...s.peerConnections, [userId]: pc } }));
    return pc;
  };

  const blankCall = {
    callState: "idle" as CallState,
    isGroupCall: false,
    activeCallId: null as string | null,
    partner: null,
    peerConnection: null,
    localStream: null,
    remoteStream: null,
    hasLocalVideo: false,
    hasRemoteVideo: false,
    groupChatId: null,
    groupChatTitle: null,
    peerConnections: {},
    remoteStreams: {},
    participants: {},
    isMuted: false,
    isCameraOff: false,
    isScreenSharing: false,
    isMinimized: false,
    audioBlocked: false,
    peerReconnecting: false,
    connectionPath: null as "direct" | "relay" | null,
    relayConfigured: null as boolean | null,
    statusMessage: null as string | null,
  };

  return {
    ...blankCall,
    callType: "audio",
    ringVolume: readStoredVolume("quickconnect_call_ring_volume", 0.3),
    callVolume: readStoredVolume("quickconnect_call_volume", 1),

    setIsMinimized: (isMinimized) => set({ isMinimized }),
    setAudioBlocked: (audioBlocked) => set({ audioBlocked }),

    setRingVolume: (volume) => {
      const v = Math.max(0, Math.min(1, Math.round(volume * 100) / 100));
      set({ ringVolume: v });
      try { localStorage.setItem("quickconnect_call_ring_volume", String(v)); } catch { /* ignore */ }
      if (ringGain) ringGain.gain.value = comfortGain(v);
    },

    setCallVolume: (volume) => {
      const v = Math.max(0, Math.min(1, Math.round(volume * 100) / 100));
      set({ callVolume: v });
      try { localStorage.setItem("quickconnect_call_volume", String(v)); } catch { /* ignore */ }
    },

    // ── socket / server sync ────────────────────────────────────────────────

    handleSocketConnected: () => {
      const { callState, isGroupCall, peerConnection, peerConnections } = get();
      // Always ask server for current call state (also cancels server-side disconnect grace timer
      // even after a recovered Socket.IO connection where `connection` doesn't re-fire).
      emit("call:sync");

      if (callState === "idle" || callState === "incoming" || callState === "outgoing") return;

      if (isGroupCall) {
        Object.keys(peerConnections).forEach((uid) => {
          const pc = peerConnections[uid];
          if (
            groupPendingRestart[uid] ||
            pc.iceConnectionState === "disconnected" ||
            pc.iceConnectionState === "failed" ||
            pc.connectionState === "disconnected" ||
            pc.connectionState === "failed"
          ) {
            void triggerGroupIceRestart(uid, "socket-reconnected");
          }
        });
      } else if (peerConnection) {
        if (
          directPendingIceRestart ||
          peerConnection.iceConnectionState === "disconnected" ||
          peerConnection.iceConnectionState === "failed" ||
          peerConnection.connectionState === "disconnected" ||
          peerConnection.connectionState === "failed"
        ) {
          void triggerDirectIceRestart("socket-reconnected");
        }
      }
    },

    handleSocketDisconnected: () => {
      const { callState } = get();
      if (callState === "connected") {
        set({ statusMessage: "Signaling reconnecting…" });
      }
    },

    handleSyncState: (payload) => {
      const { callState, activeCallId, isGroupCall, groupChatId } = get();
      if (callState === "idle") return;

      if (payload.kind === "idle") {
        // The server already ended this call while we were offline.
        get().resetCallStore();
        toast.info("Call ended");
        return;
      }

      if (!isGroupCall && payload.kind === "direct" && activeCallId && payload.callId && payload.callId !== activeCallId) {
        get().resetCallStore();
        return;
      }

      if (isGroupCall && payload.kind === "group" && groupChatId && payload.chatId && payload.chatId !== groupChatId) {
        get().resetCallStore();
      }
    },

    handleCallHandled: ({ callId, action }) => {
      const { callState, activeCallId, isGroupCall } = get();
      if (isGroupCall || callState === "idle") return;
      if (callId && activeCallId && callId !== activeCallId) return;
      if (callState === "incoming" && (action === "accepted" || action === "declined" || action === "ended")) {
        get().resetCallStore();
        if (action === "accepted") toast.info("Call answered on another device.");
      }
    },

    handlePeerReconnecting: ({ callId, chatId, fromUserId }) => {
      const { callState, isGroupCall, activeCallId, partner, groupChatId } = get();
      if (callState === "idle") return;
      if (isGroupCall) {
        if (chatId && groupChatId && chatId !== groupChatId) return;
        set({ peerReconnecting: true, statusMessage: `${get().participants[fromUserId]?.name ?? "Participant"} is reconnecting…` });
      } else {
        if (callId && activeCallId && callId !== activeCallId) return;
        if (partner && partner.id !== fromUserId) return;
        set({ peerReconnecting: true, statusMessage: "Waiting for peer to reconnect…" });
      }
    },

    handlePeerReconnected: ({ callId, chatId, fromUserId }) => {
      const { isGroupCall, activeCallId, partner, groupChatId, callState } = get();
      if (isGroupCall) {
        if (chatId && groupChatId && chatId !== groupChatId) return;
        set({
          peerReconnecting: false,
          ...(callState === "connected" ? { statusMessage: null } : {}),
        });
      } else {
        if (callId && activeCallId && callId !== activeCallId) return;
        if (partner && partner.id !== fromUserId) return;
        set({
          peerReconnecting: false,
          ...(callState === "connected" ? { statusMessage: null } : {}),
        });
      }
    },

    // ── 1:1: caller ──────────────────────────────────────────────────────────

    initiateCall: async (targetUserId, targetName, targetAvatar, type) => {
      if (get().callState !== "idle") return;
      if (!useSocketStore.getState().isConnected) {
        toast.error("You're offline. Reconnect to place a call.");
        return;
      }

      // Unlock Web Audio within user gesture.
      getAudioContext();

      const mine = ++session;
      const callId = generateCallId();
      attachNetworkListeners();

      set({
        ...blankCall,
        callState: "outgoing",
        callType: type,
        activeCallId: callId,
        partner: { id: targetUserId, name: targetName, avatarUrl: targetAvatar },
      });
      startRingtone("dial");

      try {
        const [{ stream, actualType, hasVideoTrack }, iceConfig] = await Promise.all([
          getCallMediaStream(type),
          fetchIceConfig(),
        ]);

        // Hung up while permission prompt or ICE fetch was open — release devices and abort.
        if (mine !== session) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        set({
          callType: actualType,
          localStream: stream,
          hasLocalVideo: hasVideoTrack,
          relayConfigured: iceConfig.relayConfigured,
        });

        const pc = new RTCPeerConnection(iceConfig.rtcConfig);
        set({ peerConnection: pc });
        stream.getTracks().forEach((track) => pc.addTrack(track, stream));

        // Hold candidates until offer has been emitted so callee never receives them first.
        let offerSent = false;
        const held: RTCIceCandidate[] = [];
        const sendCandidate = (c: RTCIceCandidate) =>
          emit("call:ice-candidate", { targetUserId, callId, candidate: serializeCandidate(c) });

        bindDirectConnectionHandlers(pc, mine);
        pc.onicecandidate = (e) => {
          if (!e.candidate || mine !== session) return;
          if (offerSent) sendCandidate(e.candidate);
          else held.push(e.candidate);
        };

        directMakingOffer = true;
        const offer = await pc.createOffer();
        if (mine !== session) return;
        await pc.setLocalDescription(offer);
        directMakingOffer = false;
        if (directPendingIceRestart && get().callState !== "idle" && !get().isGroupCall) {
          directPendingIceRestart = false;
          void triggerDirectIceRestart("pending-restart");
        }
        if (mine !== session) return;

        const sent = emit("call:initiate", {
          callId,
          targetUserId,
          sdp: serializeSdp(pc.localDescription ?? offer),
          callType: actualType,
        });
        if (!sent) {
          throw new Error("Connection lost while starting the call. Please try again.");
        }

        offerSent = true;
        held.splice(0).forEach(sendCandidate);

        armRingTimer(() => {
          if (mine !== session || get().callState !== "outgoing") return;
          toast.info(`${targetName} didn't answer.`);
          get().endCall();
        });
      } catch (err: any) {
        directMakingOffer = false;
        if (mine !== session) return;
        console.error("Call initiation error:", err);
        toast.error(err.message || "Couldn't start the call.");
        get().resetCallStore();
      }
    },

    // ── 1:1: callee ──────────────────────────────────────────────────────────

    receiveCall: (payload) => {
      if (get().callState !== "idle") {
        emit("call:decline", {
          targetUserId: payload.fromUserId,
          callId: payload.callId,
          reason: "busy",
        });
        return;
      }

      const mine = ++session;
      const callId = payload.callId ?? generateCallId();
      pendingOffer = payload.sdp;
      pendingCandidates = [];
      directRemoteReady = false;
      attachNetworkListeners();

      set({
        ...blankCall,
        callState: "incoming",
        callType: payload.callType,
        activeCallId: callId,
        partner: {
          id: payload.fromUserId,
          name: payload.fromUserName,
          avatarUrl: payload.fromUserAvatar,
        },
      });
      startRingtone("ring");

      // Pre-warm ICE config (with TURN credentials) while the phone is ringing so accept is instant.
      void fetchIceConfig().then((cfg) => {
        if (mine === session) set({ relayConfigured: cfg.relayConfigured });
      });

      armRingTimer(() => {
        if (mine !== session || get().callState !== "incoming") return;
        get().declineCall();
      });
    },

    acceptCall: async () => {
      const { partner, callType, activeCallId, callState } = get();
      if (!partner || callState !== "incoming") return;

      getAudioContext();
      const mine = session;
      stopRingtone();
      clearRingTimer();

      set({ callState: "connecting", statusMessage: "Connecting…" });

      try {
        const [{ stream, hasVideoTrack }, iceConfig] = await Promise.all([
          getCallMediaStream(callType),
          fetchIceConfig(),
        ]);

        if (mine !== session) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        // Preserve original callType if incoming was video so callee still sees caller's video
        // even when callee has no camera.
        set({
          localStream: stream,
          hasLocalVideo: hasVideoTrack,
          relayConfigured: iceConfig.relayConfigured,
        });

        const pc = new RTCPeerConnection(iceConfig.rtcConfig);
        set({ peerConnection: pc });

        bindDirectConnectionHandlers(pc, mine);
        pc.onicecandidate = (e) => {
          if (e.candidate && mine === session) {
            emit("call:ice-candidate", {
              targetUserId: partner.id,
              callId: activeCallId ?? undefined,
              candidate: serializeCandidate(e.candidate),
            });
          }
        };

        // Add local tracks first so the answer negotiates our media too.
        stream.getTracks().forEach((track) => pc.addTrack(track, stream));

        if (!pendingOffer) {
          throw new Error("Call offer expired. Please ask them to call again.");
        }

        await pc.setRemoteDescription(new RTCSessionDescription(pendingOffer));
        if (mine !== session) return;

        directRemoteReady = true;
        pendingOffer = null;
        flushCandidates(pc, pendingCandidates);

        const answer = await pc.createAnswer();
        if (mine !== session) return;
        await pc.setLocalDescription(answer);
        if (mine !== session) return;

        const sent = emit("call:accept", {
          targetUserId: partner.id,
          callId: activeCallId ?? undefined,
          sdp: serializeSdp(pc.localDescription ?? answer),
        });
        if (!sent) {
          throw new Error("Connection lost while answering the call.");
        }

        armConnectTimer(mine);
      } catch (err: any) {
        if (mine !== session) return;
        console.error("Error accepting call:", err);
        toast.error(err.message || "Couldn't answer the call.");
        emit("call:decline", {
          targetUserId: partner.id,
          callId: activeCallId ?? undefined,
        });
        get().resetCallStore();
      }
    },

    declineCall: () => {
      const { partner, isGroupCall, activeCallId } = get();
      if (isGroupCall) get().respondToGroupCall("declined");
      else if (partner) emit("call:decline", { targetUserId: partner.id, callId: activeCallId ?? undefined });
      get().resetCallStore();
    },

    endCall: () => {
      const { callState, partner, isGroupCall, groupChatId, activeCallId } = get();
      if (isGroupCall && groupChatId) {
        emit(callState === "outgoing" ? "call:end-group" : "call:leave-group", { chatId: groupChatId });
      } else if (partner) {
        emit("call:hangup", { targetUserId: partner.id, callId: activeCallId ?? undefined });
      }
      get().resetCallStore();
    },

    handleAnswer: (fromUserId, sdp, callId) => {
      const { peerConnection, partner, activeCallId, callState } = get();
      if (!peerConnection || partner?.id !== fromUserId || callState !== "outgoing") return;
      if (callId && activeCallId && callId !== activeCallId) return;

      const mine = session;
      stopRingtone();
      clearRingTimer();
      set({ callState: "connecting", statusMessage: "Connecting…" });
      armConnectTimer(mine);

      peerConnection
        .setRemoteDescription(new RTCSessionDescription(sdp))
        .then(() => {
          if (mine !== session || peerConnection.signalingState === "closed") return;
          directRemoteReady = true;
          flushCandidates(peerConnection, pendingCandidates);
        })
        .catch((err) => {
          if (mine !== session) return;
          console.error("Applying the answer failed:", err);
          toast.error("Couldn't negotiate the call connection.");
          get().endCall();
        });
    },

    handlePeerDeclined: (fromUserId, reason, callId) => {
      const { partner, callState, activeCallId } = get();
      if (partner?.id !== fromUserId || callState === "idle") return;
      if (callId && activeCallId && callId !== activeCallId) return;
      const partnerName = partner.name;
      get().resetCallStore();
      toast.info(reason === "busy" ? `${partnerName} is on another call.` : `${partnerName} declined the call.`);
    },

    handlePeerEnded: (fromUserId, callId) => {
      const { partner, callState, activeCallId } = get();
      if (partner?.id !== fromUserId || callState === "idle") return;
      if (callId && activeCallId && callId !== activeCallId) return;
      const wasActive = callState === "connected" || callState === "connecting" || callState === "reconnecting";
      get().resetCallStore();
      toast.info(wasActive ? "Call ended" : "Missed call");
    },

    handlePeerUnavailable: (targetUserId, callId) => {
      const { partner, callState, activeCallId } = get();
      if (partner?.id !== targetUserId || callState !== "outgoing") return;
      if (callId && activeCallId && callId !== activeCallId) return;
      const partnerName = partner.name;
      get().resetCallStore();
      toast.info(`${partnerName} isn't online right now.`);
    },

    // ── group ────────────────────────────────────────────────────────────────

    initiateGroupCall: async (chatId, chatTitle, type) => {
      if (get().callState !== "idle") return;
      if (!useSocketStore.getState().isConnected) {
        toast.error("You're offline. Reconnect to place a call.");
        return;
      }

      getAudioContext();
      const mine = ++session;
      attachNetworkListeners();
      set({
        ...blankCall,
        callState: "outgoing",
        callType: type,
        isGroupCall: true,
        groupChatId: chatId,
        groupChatTitle: chatTitle,
      });
      startRingtone("dial");

      try {
        const [{ stream, actualType, hasVideoTrack }, iceConfig] = await Promise.all([
          getCallMediaStream(type),
          fetchIceConfig(),
        ]);
        if (mine !== session) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        set({
          callType: actualType,
          localStream: stream,
          hasLocalVideo: hasVideoTrack,
          relayConfigured: iceConfig.relayConfigured,
        });
        emit("call:initiate-group", { chatId, callType: actualType });

        armRingTimer(() => {
          if (mine !== session || get().callState !== "outgoing") return;
          toast.info("Nobody joined the call.");
          get().endCall();
        });
      } catch (err: any) {
        if (mine !== session) return;
        toast.error(err.message || "Couldn't start the call.");
        get().resetCallStore();
      }
    },

    receiveGroupCall: (payload) => {
      if (get().callState !== "idle") return;
      const mine = ++session;
      attachNetworkListeners();
      set({
        ...blankCall,
        callState: "incoming",
        callType: payload.callType,
        isGroupCall: true,
        groupChatId: payload.chatId,
        groupChatTitle: payload.chatTitle,
        participants: {
          [payload.fromUserId]: {
            id: payload.fromUserId,
            name: payload.fromUserName,
            avatarUrl: payload.fromUserAvatar,
          },
        },
      });
      startRingtone("ring");
      void fetchIceConfig().then((cfg) => {
        if (mine === session) set({ relayConfigured: cfg.relayConfigured });
      });
      armRingTimer(() => {
        if (mine === session && get().callState === "incoming") get().declineCall();
      });
    },

    acceptGroupCall: async () => {
      const { groupChatId, callType, callState } = get();
      if (!groupChatId || callState !== "incoming") return;
      getAudioContext();
      const mine = session;
      stopRingtone();
      clearRingTimer();

      set({ callState: "connecting", statusMessage: "Joining call…" });

      try {
        const [{ stream, hasVideoTrack }, iceConfig] = await Promise.all([
          getCallMediaStream(callType),
          fetchIceConfig(),
        ]);
        if (mine !== session) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        set({
          localStream: stream,
          hasLocalVideo: hasVideoTrack,
          relayConfigured: iceConfig.relayConfigured,
        });
        emit("call:join-group", { chatId: groupChatId });
        get().respondToGroupCall("accepted");
        armConnectTimer(mine);
      } catch (err: any) {
        if (mine !== session) return;
        toast.error(err.message || "Couldn't join the call.");
        get().declineCall();
      }
    },

    respondToGroupCall: (status) => {
      const { groupChatId } = get();
      if (groupChatId) emit("call:group-response", { chatId: groupChatId, status });
    },

    handleParticipantJoined: async (chatId, userId) => {
      const { callState, isGroupCall, callType, groupChatId } = get();
      if (
        !isGroupCall ||
        groupChatId !== chatId ||
        callState === "idle" ||
        callState === "incoming"
      ) {
        return;
      }

      const mine = session;
      if (callState === "outgoing") {
        set({ callState: "connecting", statusMessage: "Connecting…" });
        stopRingtone();
        clearRingTimer();
        armConnectTimer(mine);
      }

      set((s) => ({
        participants: { ...s.participants, [userId]: participantInfo(chatId, userId) },
      }));

      const iceConfig = await fetchIceConfig();
      if (mine !== session) return;
      // Guard against duplicate joins or the participant leaving/offering during the await.
      if (!get().isGroupCall || get().groupChatId !== chatId || !get().participants[userId] || get().peerConnections[userId]) {
        return;
      }

      const pc = createGroupPeer(userId, iceConfig.rtcConfig, mine);
      try {
        groupMakingOffer[userId] = true;
        const offer = await pc.createOffer();
        if (mine !== session || isPeerClosed(pc)) return;
        await pc.setLocalDescription(offer);
        emit("call:offer", {
          targetUserId: userId,
          sdp: serializeSdp(pc.localDescription ?? offer),
          callType,
        });
      } catch (err) {
        console.error("Couldn't offer to new participant:", err);
      } finally {
        groupMakingOffer[userId] = false;
        if (groupPendingRestart[userId] && get().isGroupCall && get().peerConnections[userId]) {
          groupPendingRestart[userId] = false;
          void triggerGroupIceRestart(userId, "pending-restart");
        }
      }
    },

    handleParticipantLeft: (chatId, userId) => {
      const { groupChatId, peerConnections, remoteStreams, participants } = get();
      if (groupChatId !== chatId) return;
      clearGroupTimers(userId);
      const pc = peerConnections[userId];
      if (pc) {
        detachPeerHandlers(pc);
        try { pc.close(); } catch { /* ignore */ }
      }
      delete pendingGroupCandidates[userId];
      delete groupRemoteReady[userId];
      delete groupMakingOffer[userId];
      delete groupRestartAttempts[userId];
      delete groupPendingRestart[userId];
      delete groupFallbackStreams[userId];

      const { [userId]: _pc, ...pcs } = peerConnections;
      const { [userId]: _stream, ...streams } = remoteStreams;
      const { [userId]: _p, ...rest } = participants;
      set({ peerConnections: pcs, remoteStreams: streams, participants: rest });
    },

    // Unified offer handler: handles group mesh offers AND 1:1 ICE restart / renegotiation offers.
    handleOffer: async (fromUserId, sdp, _callType, callId, iceRestart) => {
      const { callState, isGroupCall, groupChatId, partner, peerConnection, activeCallId } = get();
      if (callState === "idle" || callState === "incoming") return;
      const mine = session;

      // ── 1:1 renegotiation / ICE restart ──
      if (!isGroupCall) {
        if (!peerConnection || partner?.id !== fromUserId) return;
        if (callId && activeCallId && callId !== activeCallId) return;

        const polite = isPolitePeer(fromUserId);
        const offerCollision = directMakingOffer || peerConnection.signalingState !== "stable";

        if (offerCollision && !polite) {
          console.info("[WebRTC] Ignoring colliding 1:1 offer (impolite peer)");
          return;
        }

        if (iceRestart) {
          set({ callState: "reconnecting", statusMessage: "Reconnecting call…" });
        }

        try {
          directRemoteReady = false;
          if (offerCollision && peerConnection.signalingState !== "stable") {
            await peerConnection.setLocalDescription({ type: "rollback" });
          }
          await peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
          if (mine !== session || isPeerClosed(peerConnection)) return;
          directRemoteReady = true;
          flushCandidates(peerConnection, pendingCandidates);

          const answer = await peerConnection.createAnswer();
          if (mine !== session || isPeerClosed(peerConnection)) return;
          await peerConnection.setLocalDescription(answer);
          emit("call:answer", {
            targetUserId: fromUserId,
            callId: activeCallId ?? undefined,
            sdp: pcSdp(peerConnection, answer),
          });
        } catch (err) {
          console.error("Failed to handle 1:1 renegotiation offer:", err);
        }
        return;
      }

      // ── Group mesh offer / ICE restart ──
      if (callState === "outgoing") {
        set({ callState: "connecting", statusMessage: "Connecting…" });
        stopRingtone();
        clearRingTimer();
        armConnectTimer(mine);
      }

      set((s) => ({
        participants: { ...s.participants, [fromUserId]: participantInfo(groupChatId, fromUserId) },
      }));

      let pc = get().peerConnections[fromUserId];
      if (!pc || pc.signalingState === "closed") {
        const iceConfig = await fetchIceConfig();
        if (mine !== session || !get().isGroupCall) return;
        pc = get().peerConnections[fromUserId];
        if (!pc || pc.signalingState === "closed") {
          pc = createGroupPeer(fromUserId, iceConfig.rtcConfig, mine);
        }
      }

      const polite = isPolitePeer(fromUserId);
      const offerCollision = Boolean(groupMakingOffer[fromUserId]) || pc.signalingState !== "stable";
      if (offerCollision && !polite) {
        console.info(`[WebRTC] Ignoring colliding group offer from ${fromUserId} (impolite peer)`);
        return;
      }

      try {
        groupRemoteReady[fromUserId] = false;
        if (offerCollision && pc.signalingState !== "stable") {
          await pc.setLocalDescription({ type: "rollback" });
        }
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (mine !== session || isPeerClosed(pc)) return;
        groupRemoteReady[fromUserId] = true;
        if (pendingGroupCandidates[fromUserId]) {
          flushCandidates(pc, pendingGroupCandidates[fromUserId]);
          delete pendingGroupCandidates[fromUserId];
        }
        const answer = await pc.createAnswer();
        if (mine !== session || isPeerClosed(pc)) return;
        await pc.setLocalDescription(answer);
        emit("call:answer", {
          targetUserId: fromUserId,
          sdp: pcSdp(pc, answer),
        });
      } catch (err) {
        console.error("Couldn't answer group offer:", err);
      }
    },

    // Unified answer handler: handles group mesh answers AND 1:1 ICE restart answers.
    handleAnswerSignal: async (fromUserId, sdp, callId) => {
      const { isGroupCall, peerConnection, partner, activeCallId } = get();
      const mine = session;

      if (!isGroupCall) {
        if (!peerConnection || partner?.id !== fromUserId) return;
        if (callId && activeCallId && callId !== activeCallId) return;
        try {
          await peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
          if (mine !== session || isPeerClosed(peerConnection)) return;
          directRemoteReady = true;
          flushCandidates(peerConnection, pendingCandidates);
        } catch (err) {
          console.error("Couldn't apply 1:1 renegotiation answer:", err);
        }
        return;
      }

      const pc = get().peerConnections[fromUserId];
      if (!pc || isPeerClosed(pc)) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        if (mine !== session || isPeerClosed(pc)) return;
        groupRemoteReady[fromUserId] = true;
        if (pendingGroupCandidates[fromUserId]) {
          flushCandidates(pc, pendingGroupCandidates[fromUserId]);
          delete pendingGroupCandidates[fromUserId];
        }
      } catch (err) {
        console.error("Couldn't apply group answer:", err);
      }
    },

    handleGroupEnded: (chatId) => {
      const { isGroupCall, groupChatId, callState } = get();
      if (!isGroupCall || groupChatId !== chatId || callState === "idle") return;
      const wasActive = callState === "connected" || callState === "connecting" || callState === "reconnecting";
      get().resetCallStore();
      toast.info(wasActive ? "Group call ended" : "Missed group call");
    },

    // ── ICE candidate handling ───────────────────────────────────────────────

    handleIceCandidate: (candidate, fromUserId, callId) => {
      const { isGroupCall, peerConnections, peerConnection, partner, activeCallId } = get();

      if (isGroupCall) {
        if (!fromUserId) return;
        const pc = peerConnections[fromUserId];
        if (pc && groupRemoteReady[fromUserId] && pc.remoteDescription && pc.signalingState !== "closed") {
          safeAddCandidate(pc, candidate);
        } else {
          (pendingGroupCandidates[fromUserId] ??= []).push(candidate);
        }
        return;
      }

      if (fromUserId && partner && fromUserId !== partner.id) return;
      if (callId && activeCallId && callId !== activeCallId) return;

      if (peerConnection && directRemoteReady && peerConnection.remoteDescription && peerConnection.signalingState !== "closed") {
        safeAddCandidate(peerConnection, candidate);
      } else {
        pendingCandidates.push(candidate);
      }
    },

    // ── controls ─────────────────────────────────────────────────────────────

    toggleMute: () => {
      const { localStream, isMuted } = get();
      localStream?.getAudioTracks().forEach((t) => {
        t.enabled = isMuted;
      });
      set({ isMuted: !isMuted });
    },

    toggleCamera: () => {
      const { localStream, isCameraOff, isScreenSharing, hasLocalVideo } = get();
      if (isScreenSharing) {
        void get().toggleScreenShare();
        return;
      }
      if (!hasLocalVideo) return;
      localStream?.getVideoTracks().forEach((t) => {
        t.enabled = isCameraOff;
      });
      set({ isCameraOff: !isCameraOff });
    },

    toggleScreenShare: async () => {
      const { localStream: initialStream, isScreenSharing, isCameraOff, callType } = get();
      if (!initialStream || callType !== "video") return;
      const mine = session;

      const swapVideoTrack = async (next: MediaStreamTrack) => {
        const current = get();
        const currentPeers = [
          ...(current.peerConnection ? [current.peerConnection] : []),
          ...Object.values(current.peerConnections),
        ];
        await Promise.all(
          currentPeers.map(async (pc) => {
            const sender = getVideoSender(pc);
            if (sender) {
              try {
                await sender.replaceTrack(next);
              } catch (err) {
                console.error("Failed to replace video track:", err);
              }
            }
          })
        );
        if (mine !== session) {
          next.stop();
          return false;
        }
        const liveStream = get().localStream;
        if (!liveStream) {
          next.stop();
          return false;
        }
        const audioTracks = liveStream.getAudioTracks();
        const oldVideo = liveStream.getVideoTracks();
        oldVideo.forEach((t) => t.stop());
        // Build a fresh MediaStream reference so video tiles rebind cleanly across browsers.
        const updated = new MediaStream([...audioTracks, next]);
        set({ localStream: updated, hasLocalVideo: true });
        return true;
      };

      try {
        if (!isScreenSharing) {
          const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
          const track = display.getVideoTracks()[0];
          if (mine !== session || !track) {
            display.getTracks().forEach((t) => t.stop());
            return;
          }
          track.onended = () => {
            if (mine === session && get().isScreenSharing) void get().toggleScreenShare();
          };
          if (await swapVideoTrack(track)) {
            set({ isScreenSharing: true, isCameraOff: false });
          }
        } else {
          const camera = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
          });
          const track = camera.getVideoTracks()[0];
          if (mine !== session || !track) {
            camera.getTracks().forEach((t) => t.stop());
            return;
          }
          track.enabled = !isCameraOff;
          if (await swapVideoTrack(track)) {
            set({ isScreenSharing: false });
          }
        }
      } catch (err: any) {
        if (err?.name !== "NotAllowedError") {
          toast.error("Couldn't change screen sharing.");
        }
      }
    },

    resetCallStore: () => {
      session++;
      closeEverything();
      set({ ...blankCall });
    },
  };
});

function pcSdp(pc: RTCPeerConnection, fallback: RTCSessionDescriptionInit): { type: RTCSdpType; sdp?: string } {
  return serializeSdp(pc.localDescription ?? fallback);
}
