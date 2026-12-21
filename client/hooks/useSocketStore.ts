import { create } from "zustand";
import { io, Socket } from "socket.io-client";
import { toast } from "sonner";
import { useChatStore, type Message } from "./useChatStore";
import { useCallStore } from "./useCallStore";
import { useAuthStore } from "./useAuthStore";
import { refreshChat } from "@lib/chatLoader";
import { playChime } from "@lib/sound";
import { fetchIceConfig } from "@lib/webrtc";

const WS_BASE_URL = (process.env.NEXT_PUBLIC_WS_URL || "http://localhost:5000").replace(/\/+$/, "");

interface SocketState {
  socket: Socket | null;
  isConnected: boolean;
  /** Increments each time the socket reconnects after a drop, so screens can re-sync missed data. */
  reconnectCount: number;
  connectSocket: (token: string) => void;
  disconnectSocket: () => void;
}

export const useSocketStore = create<SocketState>((set, get) => ({
  socket: null,
  isConnected: false,
  reconnectCount: 0,

  connectSocket: (token) => {
    const existing = get().socket;
    if (existing) {
      const existingToken = (existing.auth as { token?: string } | undefined)?.token;
      if (existingToken === token && (existing.connected || existing.active)) return;
      existing.removeAllListeners();
      existing.disconnect();
    }

    const socket = io(WS_BASE_URL, {
      auth: { token },
      // Prefer WebSocket, fall back to HTTP long-polling on restrictive firewalls/mobile proxies.
      transports: ["websocket", "polling"],
      upgrade: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 300,
      reconnectionDelayMax: 4000,
      timeout: 15000,
    });

    let hasConnectedBefore = false;

    socket.on("connect", () => {
      set((s) => ({
        isConnected: true,
        reconnectCount: hasConnectedBefore && !socket.recovered ? s.reconnectCount + 1 : s.reconnectCount,
      }));
      hasConnectedBefore = true;
      useCallStore.getState().handleSocketConnected();
      // Pre-warm STUN/TURN configuration so placing or answering a call is fast.
      void fetchIceConfig();
    });

    socket.on("disconnect", () => {
      set({ isConnected: false });
      useCallStore.getState().handleSocketDisconnected();
    });

    socket.on("connect_error", (err) => {
      // An expired/invalid token will never succeed — send the user back to sign in.
      if (/token/i.test(err.message)) {
        socket.disconnect();
        void import("@lib/session").then(({ clearSession }) => {
          clearSession();
          if (!window.location.pathname.startsWith("/login")) window.location.href = "/login";
        });
      }
    });

    // ── messages ────────────────────────────────────────────────────────────

    socket.on("message:new", async (message) => {
      const chats = useChatStore.getState();
      const myId = useAuthStore.getState().user?.id;
      const fromOther = message.senderId !== myId; // Check whether message came from another user
      const isSystem = message.type === "SYSTEM";

      let fetchedUnread: number | null = null;
      if (!chats.chats.some((c) => c.id === message.chatId)) {
        try {
          const chat = await refreshChat(message.chatId);
          // The server's unread count already includes this message.
          fetchedUnread = chat.unreadCount ?? 0;
        } catch (err) {
          console.error("Failed to fetch new chat details:", err);
        }
      }
      // Insert the message into the zustand chat store
      useChatStore.getState().addMessage(message.chatId, message);

      if (fromOther && !isSystem) {
        const viewing =
          useChatStore.getState().selectedChatId === message.chatId && document.visibilityState === "visible";
        if (!viewing && fetchedUnread === null) useChatStore.getState().incrementUnread(message.chatId);
        // If the message is not read yet, send a delivery receipt
        socket.emit("message:delivered", { messageId: message.id, chatId: message.chatId });
      }

      notify(message, fromOther && !isSystem);
    });

    socket.on("message:delivered", (p) => useChatStore.getState().updateReceipt(p.chatId, p.messageId, p.receipt));
    socket.on("message:read", (p) => useChatStore.getState().updateReceipt(p.chatId, p.messageId, p.receipt));

    socket.on("message:deleted-for-everyone", (p: { chatId: string; messageId: string }) => {
      useChatStore.getState().markMessageDeletedForEveryone(p.chatId, p.messageId);
    });

    socket.on("chat:deleted", (p: { chatId: string }) => useChatStore.getState().deleteChat(p.chatId));

    socket.on("chat:updated", (p: { chatId: string }) => {
      refreshChat(p.chatId).catch(() => undefined);
    });

    // ── presence / typing ───────────────────────────────────────────────────

    socket.on("presence:change", (p: { userId: string; status: "online" | "offline"; lastSeen?: string }) => {
      useChatStore.getState().setOnlineStatus(p.userId, p.status === "online" ? "online" : p.lastSeen || "offline");
    });

    socket.on("typing:start", (p: { chatId: string; userId: string }) =>
      useChatStore.getState().setUserTyping(p.chatId, p.userId, true));
    socket.on("typing:stop", (p: { chatId: string; userId: string }) =>
      useChatStore.getState().setUserTyping(p.chatId, p.userId, false));

    // ── 1:1 calls ───────────────────────────────────────────────────────────

    const calls = () => useCallStore.getState();
    socket.on("call:incoming", (p) => calls().receiveCall(p));
    socket.on("call:answered", (p) => calls().handleAnswer(p.fromUserId, p.sdp, p.callId));
    socket.on("call:declined", (p) => calls().handlePeerDeclined(p.fromUserId, p.reason, p.callId));
    socket.on("call:ended", (p) => calls().handlePeerEnded(p.fromUserId, p.callId));
    socket.on("call:unavailable", (p) => calls().handlePeerUnavailable(p.targetUserId, p.callId));
    socket.on("call:ice-candidate", (p) => calls().handleIceCandidate(p.candidate, p.fromUserId, p.callId));
    socket.on("call:handled", (p) => calls().handleCallHandled(p));
    socket.on("call:peer-reconnecting", (p) => calls().handlePeerReconnecting(p));
    socket.on("call:peer-reconnected", (p) => calls().handlePeerReconnected(p));
    socket.on("call:sync-state", (p) => calls().handleSyncState(p));

    // ── group calls & 1:1 renegotiation ─────────────────────────────────────

    socket.on("call:incoming-group", (p) => calls().receiveGroupCall(p));
    socket.on("call:participant-joined", (p) => void calls().handleParticipantJoined(p.chatId, p.userId));
    socket.on("call:participant-left", (p) => calls().handleParticipantLeft(p.chatId, p.userId));
    socket.on("call:group-ended", (p) => calls().handleGroupEnded(p.chatId));
    socket.on("call:group-busy", () => {
      calls().resetCallStore();
      toast.info("There's already a call in progress in this group.");
    });
    socket.on("call:group-response", (p) => {
      const name = p.userName || "Someone";
      if (p.status === "accepted") toast.success(`${name} joined the call`);
      else toast.info(`${name} declined the call`);
    });
    socket.on("call:offer", (p) => void calls().handleOffer(p.fromUserId, p.sdp, p.callType, p.callId, p.iceRestart));
    socket.on("call:answer", (p) => void calls().handleAnswerSignal(p.fromUserId, p.sdp, p.callId));

    set({ socket });
  },

  disconnectSocket: () => {
    const { socket } = get();
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
    }
    set({ socket: null, isConnected: false, reconnectCount: 0 });
  },
}));

function notify(message: Message, isIncoming: boolean) {
  if (typeof window === "undefined" || message.type === "SYSTEM") return;

  if (!isIncoming) {
    playChime("outgoing");
    return;
  }
  playChime("incoming");

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  if (localStorage.getItem("settings-notifications-enabled") === "false") return;

  const chatId = useChatStore.getState().selectedChatId;
  const isBackground = document.visibilityState === "hidden" || !document.hasFocus();
  if (!isBackground && chatId === message.chatId) return;

  const showPreviews = localStorage.getItem("settings-notifications-preview") !== "false";
  const body = showPreviews ? message.content || "Sent an attachment" : "New message";
  const n = new Notification(message.sender?.name || "New message", { body, tag: message.chatId });
  n.onclick = () => {
    window.focus();
    // Navigate via SPA router event so clicking a notification doesn't drop an active call.
    window.dispatchEvent(new CustomEvent("qc:navigate", { detail: `/chats/${message.chatId}` }));
  };
}
