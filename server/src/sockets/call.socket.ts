import crypto from "crypto";
import type { Server, Socket } from "socket.io";
import { prisma } from "../config/prisma.js";
import { getChatMemberIds, getContactIds } from "../services/membership.service.js";

type CallType = "audio" | "video";

interface DirectCallSession {
  callId: string;
  callerId: string;
  calleeId: string;
  callType: CallType;
  status: "ringing" | "connected";
  callerSocketId: string | null;
  calleeSocketId: string | null;
  createdAt: number;
}

interface GroupCallSession {
  chatId: string;
  initiatorId: string;
  callType: CallType;
  participants: Set<string>;
  createdAt: number;
}

const DISCONNECT_GRACE_MS = 15_000;
const MAX_SDP_BYTES = 120_000;
const MAX_CANDIDATE_BYTES = 10_000;
const VALID_SDP_TYPES = new Set(["offer", "answer", "pranswer", "rollback"]);

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
const isCallType = (v: unknown): v is CallType => v === "audio" || v === "video";

function isSdp(v: unknown): v is { type: string; sdp?: string } {
  if (typeof v !== "object" || v === null) return false;
  const candidate = v as { type?: unknown; sdp?: unknown };
  if (typeof candidate.type !== "string" || !VALID_SDP_TYPES.has(candidate.type)) return false;
  if (candidate.type !== "rollback" && typeof candidate.sdp !== "string") return false;
  try {
    return JSON.stringify(v).length < MAX_SDP_BYTES;
  } catch {
    return false;
  }
}

function isIceCandidate(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const c = v as { candidate?: unknown };
  if (typeof c.candidate !== "string") return false;
  try {
    return JSON.stringify(v).length < MAX_CANDIDATE_BYTES;
  } catch {
    return false;
  }
}

/** 1:1 calls in progress (ringing or connected): userId -> shared session. */
const directCallsByUser = new Map<string, DirectCallSession>();

/** Group calls in progress, keyed by chat. */
const groupCalls = new Map<string, GroupCallSession>();

/** Grace-period timers so brief Wi-Fi ↔ mobile data handoffs don't kill live calls. */
const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

const userRoom = (id: string) => `user:${id}`;

async function profileOf(userId: string) {
  return prisma.user.findUnique({ where: { id: userId }, select: { name: true, avatarUrl: true } });
}

async function isOnline(io: Server, userId: string) {
  return (await io.in(userRoom(userId)).fetchSockets()).length > 0;
}

function isInAnyGroupCall(userId: string): boolean {
  for (const call of groupCalls.values()) {
    if (call.participants.has(userId)) return true;
  }
  return false;
}

function findGroupCallFor(userId: string): GroupCallSession | null {
  for (const call of groupCalls.values()) {
    if (call.participants.has(userId)) return call;
  }
  return null;
}

function endDirectSession(session: DirectCallSession) {
  if (directCallsByUser.get(session.callerId)?.callId === session.callId) {
    directCallsByUser.delete(session.callerId);
  }
  if (directCallsByUser.get(session.calleeId)?.callId === session.callId) {
    directCallsByUser.delete(session.calleeId);
  }
}

function peerOf(session: DirectCallSession, userId: string): string {
  return session.callerId === userId ? session.calleeId : session.callerId;
}

function cancelDisconnectTimer(userId: string): boolean {
  const timer = disconnectTimers.get(userId);
  if (!timer) return false;
  clearTimeout(timer);
  disconnectTimers.delete(userId);
  return true;
}

/** Sends a signal to the specific participating socket when known, else the user room. */
function emitToDirectTarget(io: Server, session: DirectCallSession, targetUserId: string, event: string, payload: unknown) {
  const targetSocketId =
    session.callerId === targetUserId ? session.callerSocketId : session.calleeSocketId;
  if (targetSocketId && io.sockets.sockets.has(targetSocketId)) {
    io.to(targetSocketId).emit(event, payload);
  } else {
    io.to(userRoom(targetUserId)).emit(event, payload);
  }
}

function matchesDirectSession(userId: string, targetUserId: unknown, callId: unknown): DirectCallSession | null {
  if (!isId(targetUserId)) return null;
  const session = directCallsByUser.get(userId);
  if (!session) return null;
  if (peerOf(session, userId) !== targetUserId) return null;
  if (callId !== undefined && callId !== null && session.callId !== callId) return null;
  return session;
}

function notifyReconnectedIfActive(io: Server, userId: string, socketId: string) {
  const wasGracePending = cancelDisconnectTimer(userId);

  const direct = directCallsByUser.get(userId);
  if (direct) {
    const prevSocketId = direct.callerId === userId ? direct.callerSocketId : direct.calleeSocketId;
    const prevAlive = Boolean(prevSocketId && io.sockets.sockets.has(prevSocketId));
    // Only take over the active call socket if the previous one is gone or a grace timer fired.
    if (wasGracePending || !prevAlive) {
      if (direct.callerId === userId) direct.callerSocketId = socketId;
      else direct.calleeSocketId = socketId;
    }

    if (wasGracePending) {
      const otherId = peerOf(direct, userId);
      io.to(userRoom(otherId)).emit("call:peer-reconnected", {
        callId: direct.callId,
        fromUserId: userId,
      });
    }
    return;
  }

  if (wasGracePending) {
    const group = findGroupCallFor(userId);
    if (group) {
      for (const participantId of group.participants) {
        if (participantId !== userId) {
          io.to(userRoom(participantId)).emit("call:peer-reconnected", {
            chatId: group.chatId,
            fromUserId: userId,
          });
        }
      }
    }
  }
}

/** Evicts a removed member from an active group call so they can no longer signal in it. */
export async function removeUserFromGroupCall(io: Server, chatId: string, targetUserId: string) {
  const call = groupCalls.get(chatId);
  if (!call || !call.participants.delete(targetUserId)) return;

  io.to(userRoom(targetUserId)).emit("call:group-ended", { chatId });

  const members = await getChatMemberIds(chatId);
  for (const memberId of members) {
    if (memberId !== targetUserId) {
      io.to(userRoom(memberId)).emit("call:participant-left", { chatId, userId: targetUserId });
    }
  }

  if (call.participants.size === 0 && groupCalls.get(chatId) === call) {
    groupCalls.delete(chatId);
    for (const memberId of members) {
      io.to(userRoom(memberId)).emit("call:group-ended", { chatId });
    }
  }
}

/** Force-ends an active group call and notifies the given members (used on delete / owner end). */
export function endGroupCall(io: Server, chatId: string, memberIds: string[]) {
  const call = groupCalls.get(chatId);
  if (!call) return;

  const recipients = new Set([...memberIds, ...call.participants]);
  groupCalls.delete(chatId);
  for (const memberId of recipients) {
    io.to(userRoom(memberId)).emit("call:group-ended", { chatId });
  }
}

export function setupCallSockets(io: Server, socket: Socket) {
  const userId = socket.data.userId as string | undefined;
  if (!userId) return;

  // Cancel any pending disconnect grace timer if this socket came back online.
  notifyReconnectedIfActive(io, userId, socket.id);

  // Callers must already share a chat with the person they ring.
  const canReach = async (targetId: string) => isId(targetId) && (await getContactIds(userId)).includes(targetId);

  const otherMembers = async (chatId: string) =>
    (await getChatMemberIds(chatId)).filter((id) => id !== userId);

  const amMember = async (chatId: string) => (await getChatMemberIds(chatId)).includes(userId);

  const leaveGroupCall = async (chatId: string, leavingUserId: string = userId) => {
    const call = groupCalls.get(chatId);
    if (!call || !call.participants.delete(leavingUserId)) return;

    const members = await getChatMemberIds(chatId);
    for (const memberId of members) {
      if (memberId !== leavingUserId) {
        io.to(userRoom(memberId)).emit("call:participant-left", { chatId, userId: leavingUserId });
      }
    }

    // Last person out ends the call for anyone still being rung.
    if (call.participants.size === 0 && groupCalls.get(chatId) === call) {
      groupCalls.delete(chatId);
      for (const memberId of members) {
        io.to(userRoom(memberId)).emit("call:group-ended", { chatId });
      }
    }
  };

  // ── reconnect sync ──────────────────────────────────────────────────────────

  socket.on("call:sync", () => {
    notifyReconnectedIfActive(io, userId, socket.id);

    const direct = directCallsByUser.get(userId);
    if (direct) {
      socket.emit("call:sync-state", {
        kind: "direct",
        callId: direct.callId,
        peerId: peerOf(direct, userId),
        callType: direct.callType,
        status: direct.status,
      });
      return;
    }

    const group = findGroupCallFor(userId);
    if (group) {
      socket.emit("call:sync-state", {
        kind: "group",
        chatId: group.chatId,
        callType: group.callType,
        participants: [...group.participants].filter((id) => id !== userId),
      });
      return;
    }

    socket.emit("call:sync-state", { kind: "idle" });
  });

  // ── 1:1 calls ───────────────────────────────────────────────────────────────

  socket.on("call:initiate", async (payload: any = {}) => {
    try {
      const { targetUserId, sdp, callType, callId: requestedCallId } = payload;
      if (!isId(targetUserId) || !isCallType(callType) || !isSdp(sdp) || targetUserId === userId) return;

      const callId = isId(requestedCallId) ? requestedCallId : crypto.randomUUID();

      if (!(await canReach(targetUserId))) return;

      if (directCallsByUser.has(userId) || isInAnyGroupCall(userId)) {
        socket.emit("call:declined", { fromUserId: targetUserId, callId, reason: "busy" });
        return;
      }
      if (directCallsByUser.has(targetUserId) || isInAnyGroupCall(targetUserId)) {
        socket.emit("call:declined", { fromUserId: targetUserId, callId, reason: "busy" });
        return;
      }
      if (!(await isOnline(io, targetUserId))) {
        socket.emit("call:unavailable", { targetUserId, callId });
        return;
      }

      const caller = await profileOf(userId);

      // Re-check synchronously right before claiming the slot to prevent simultaneous glare overwrites.
      if (
        directCallsByUser.has(userId) ||
        directCallsByUser.has(targetUserId) ||
        isInAnyGroupCall(userId) ||
        isInAnyGroupCall(targetUserId)
      ) {
        socket.emit("call:declined", { fromUserId: targetUserId, callId, reason: "busy" });
        return;
      }

      const session: DirectCallSession = {
        callId,
        callerId: userId,
        calleeId: targetUserId,
        callType,
        status: "ringing",
        callerSocketId: socket.id,
        calleeSocketId: null,
        createdAt: Date.now(),
      };
      directCallsByUser.set(userId, session);
      directCallsByUser.set(targetUserId, session);

      io.to(userRoom(targetUserId)).emit("call:incoming", {
        callId,
        fromUserId: userId,
        fromUserName: caller?.name ?? "Someone",
        fromUserAvatar: caller?.avatarUrl ?? null,
        sdp,
        callType,
      });
    } catch (err) {
      console.error("Error in call:initiate:", err);
    }
  });

  socket.on("call:accept", ({ targetUserId, sdp, callId }: any = {}) => {
    const session = matchesDirectSession(userId, targetUserId, callId);
    if (!session || !isSdp(sdp)) return;
    if (session.calleeId !== userId) return;
    if (session.status !== "ringing") {
      // Another tab/device of the callee already answered this call.
      socket.emit("call:handled", { callId: session.callId, action: "accepted" });
      return;
    }

    session.status = "connected";
    session.calleeSocketId = socket.id;

    // Tell the caller directly.
    emitToDirectTarget(io, session, session.callerId, "call:answered", {
      callId: session.callId,
      fromUserId: userId,
      sdp,
    });

    // Silence any other ringing tabs/devices belonging to the callee without declining.
    socket.to(userRoom(userId)).emit("call:handled", {
      callId: session.callId,
      action: "accepted",
    });
  });

  socket.on("call:decline", ({ targetUserId, reason, callId }: any = {}) => {
    const session = matchesDirectSession(userId, targetUserId, callId);
    if (!session) return;

    // Ignore delayed declines from a secondary ringing tab after the call was already accepted.
    if (session.status === "connected" && session.calleeSocketId && session.calleeSocketId !== socket.id && session.callerSocketId !== socket.id) {
      return;
    }

    endDirectSession(session);
    emitToDirectTarget(io, session, targetUserId, "call:declined", {
      callId: session.callId,
      fromUserId: userId,
      reason: reason === "busy" ? "busy" : "declined",
    });
    socket.to(userRoom(userId)).emit("call:handled", {
      callId: session.callId,
      action: "declined",
    });
  });

  socket.on("call:hangup", ({ targetUserId, callId }: any = {}) => {
    const session = matchesDirectSession(userId, targetUserId, callId);
    if (!session) return;

    cancelDisconnectTimer(userId);
    cancelDisconnectTimer(targetUserId);
    endDirectSession(session);

    io.to(userRoom(targetUserId)).emit("call:ended", {
      callId: session.callId,
      fromUserId: userId,
    });
    socket.to(userRoom(userId)).emit("call:handled", {
      callId: session.callId,
      action: "ended",
    });
  });

  // Used by both 1:1 (including ICE restarts) and group calls. Sender id always comes from verified socket.
  socket.on("call:ice-candidate", ({ targetUserId, candidate, callId }: any = {}) => {
    if (!isId(targetUserId) || !isIceCandidate(candidate)) return;

    const direct = matchesDirectSession(userId, targetUserId, callId);
    if (direct) {
      emitToDirectTarget(io, direct, targetUserId, "call:ice-candidate", {
        callId: direct.callId,
        fromUserId: userId,
        candidate,
      });
      return;
    }

    const sharedGroup = [...groupCalls.values()].find(
      (call) => call.participants.has(userId) && call.participants.has(targetUserId)
    );
    if (!sharedGroup) return;

    io.to(userRoom(targetUserId)).emit("call:ice-candidate", {
      chatId: sharedGroup.chatId,
      fromUserId: userId,
      candidate,
    });
  });

  // Unified offer/answer relay for group mesh AND 1:1 renegotiation / ICE restarts.
  const relayOfferOrAnswer = (event: "call:offer" | "call:answer") =>
    ({ targetUserId, sdp, callType, callId, iceRestart }: any = {}) => {
      if (!isId(targetUserId) || !isSdp(sdp)) return;

      const direct = matchesDirectSession(userId, targetUserId, callId);
      if (direct) {
        emitToDirectTarget(io, direct, targetUserId, event, {
          callId: direct.callId,
          fromUserId: userId,
          sdp,
          ...(event === "call:offer" && isCallType(callType) ? { callType } : {}),
          ...(iceRestart ? { iceRestart: true } : {}),
        });
        return;
      }

      const sharedGroup = [...groupCalls.values()].find(
        (call) => call.participants.has(userId) && call.participants.has(targetUserId)
      );
      if (!sharedGroup) return;

      io.to(userRoom(targetUserId)).emit(event, {
        chatId: sharedGroup.chatId,
        fromUserId: userId,
        sdp,
        ...(event === "call:offer" && isCallType(callType) ? { callType } : {}),
        ...(iceRestart ? { iceRestart: true } : {}),
      });
    };
  socket.on("call:offer", relayOfferOrAnswer("call:offer"));
  socket.on("call:answer", relayOfferOrAnswer("call:answer"));

  // ── group calls ─────────────────────────────────────────────────────────────

  socket.on("call:initiate-group", async ({ chatId, callType }: any = {}) => {
    try {
      if (!isId(chatId) || !isCallType(callType) || !(await amMember(chatId))) return;

      if (directCallsByUser.has(userId) || isInAnyGroupCall(userId)) {
        socket.emit("call:group-busy", { chatId, reason: "caller-busy" });
        return;
      }

      if (groupCalls.has(chatId)) {
        socket.emit("call:group-busy", { chatId });
        return;
      }

      const [chat, caller, others] = await Promise.all([
        prisma.chat.findUnique({ where: { id: chatId }, select: { title: true, photoUrl: true } }),
        profileOf(userId),
        otherMembers(chatId),
      ]);

      // Re-check synchronously after awaits.
      if (groupCalls.has(chatId) || directCallsByUser.has(userId) || isInAnyGroupCall(userId)) {
        socket.emit("call:group-busy", { chatId });
        return;
      }

      groupCalls.set(chatId, {
        chatId,
        initiatorId: userId,
        callType,
        participants: new Set([userId]),
        createdAt: Date.now(),
      });

      for (const memberId of others) {
        io.to(userRoom(memberId)).emit("call:incoming-group", {
          chatId,
          chatTitle: chat?.title ?? "Group",
          chatAvatar: chat?.photoUrl ?? null,
          fromUserId: userId,
          fromUserName: caller?.name ?? "Someone",
          fromUserAvatar: caller?.avatarUrl ?? null,
          callType,
        });
      }
    } catch (err) {
      console.error("Error in call:initiate-group:", err);
    }
  });

  socket.on("call:join-group", async ({ chatId }: any = {}) => {
    try {
      if (!isId(chatId) || !(await amMember(chatId))) return;
      const call = groupCalls.get(chatId);
      if (!call) {
        socket.emit("call:group-ended", { chatId });
        return;
      }
      if (call.participants.has(userId)) return;
      if (directCallsByUser.has(userId) || isInAnyGroupCall(userId)) {
        socket.emit("call:group-busy", { chatId, reason: "caller-busy" });
        return;
      }

      const existingParticipants = [...call.participants];
      call.participants.add(userId);

      // Notify only active participants so they create peer connections for the newcomer.
      for (const participantId of existingParticipants) {
        io.to(userRoom(participantId)).emit("call:participant-joined", { chatId, userId });
      }
    } catch (err) {
      console.error("Error in call:join-group:", err);
    }
  });

  socket.on("call:group-response", async ({ chatId, status }: any = {}) => {
    try {
      if (!isId(chatId) || !["accepted", "declined"].includes(status) || !(await amMember(chatId))) return;
      const call = groupCalls.get(chatId);
      if (!call) return;

      const responder = await profileOf(userId);
      for (const participantId of call.participants) {
        if (participantId !== userId) {
          io.to(userRoom(participantId)).emit("call:group-response", {
            chatId,
            userId,
            userName: responder?.name ?? "Someone",
            status,
          });
        }
      }
    } catch (err) {
      console.error("Error in call:group-response:", err);
    }
  });

  socket.on("call:end-group", async ({ chatId }: any = {}) => {
    try {
      if (!isId(chatId)) return;
      const call = groupCalls.get(chatId);
      if (!call || call.initiatorId !== userId) return;
      const members = await getChatMemberIds(chatId);
      endGroupCall(io, chatId, members);
    } catch (err) {
      console.error("Error in call:end-group:", err);
    }
  });

  socket.on("call:leave-group", async ({ chatId }: any = {}) => {
    try {
      if (isId(chatId)) await leaveGroupCall(chatId);
    } catch (err) {
      console.error("Error in call:leave-group:", err);
    }
  });

  // ── disconnect with reconnect grace period ──────────────────────────────────

  socket.on("disconnect", async () => {
    try {
      const direct = directCallsByUser.get(userId);
      const group = findGroupCallFor(userId);
      const isDirectCallSocket = Boolean(
        direct &&
          (direct.callerId === userId
            ? direct.callerSocketId === socket.id
            : direct.calleeSocketId === socket.id)
      );

      // Keep the call alive when an idle secondary tab closes. If the active call tab itself
      // closed (or the user's last socket dropped), start the grace timer so dead calls don't
      // leave the user stuck as "busy" forever.
      const online = await isOnline(io, userId);
      if (online && !isDirectCallSocket) return;
      if (!direct && !group) return;

      // For a direct call whose active socket closed while another tab stayed open, skip
      // tearing down if the user re-synced on another socket during the await above.
      if (direct && online && direct.callerId === userId && direct.callerSocketId !== socket.id) return;
      if (direct && online && direct.calleeId === userId && direct.calleeSocketId !== socket.id) return;

      if (direct && (isDirectCallSocket || !online)) {
        const partnerId = peerOf(direct, userId);
        io.to(userRoom(partnerId)).emit("call:peer-reconnecting", {
          callId: direct.callId,
          fromUserId: userId,
        });
      } else if (group && !online) {
        for (const participantId of group.participants) {
          if (participantId !== userId) {
            io.to(userRoom(participantId)).emit("call:peer-reconnecting", {
              chatId: group.chatId,
              fromUserId: userId,
            });
          }
        }
      }

      cancelDisconnectTimer(userId);
      const snapshotCallId = direct && (isDirectCallSocket || !online) ? direct.callId : null;
      const snapshotSocketId = socket.id;
      const snapshotGroupChatId = group && !online ? group.chatId : null;

      const timer = setTimeout(async () => {
        disconnectTimers.delete(userId);
        try {
          const stillOnline = await isOnline(io, userId);

          if (snapshotCallId) {
            const current = directCallsByUser.get(userId);
            if (current && current.callId === snapshotCallId) {
              const activeSocketUnchanged =
                current.callerId === userId
                  ? current.callerSocketId === snapshotSocketId
                  : current.calleeSocketId === snapshotSocketId;
              // End if user is still offline, OR if the dead call tab was never replaced via call:sync.
              if (!stillOnline || activeSocketUnchanged) {
                const partnerId = peerOf(current, userId);
                endDirectSession(current);
                io.to(userRoom(partnerId)).emit("call:ended", {
                  callId: current.callId,
                  fromUserId: userId,
                });
              }
            }
          }

          if (snapshotGroupChatId && !stillOnline) {
            await leaveGroupCall(snapshotGroupChatId, userId);
          }
        } catch (err) {
          console.error("Error finalizing call cleanup after disconnect grace:", err);
        }
      }, DISCONNECT_GRACE_MS);

      disconnectTimers.set(userId, timer);
    } catch (err) {
      console.error("Error cleaning up calls on disconnect:", err);
    }
  });
}
