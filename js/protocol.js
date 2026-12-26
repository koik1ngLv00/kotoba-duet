// 通信プロトコル定義。通信方式（PeerJS 等）に依存しない純粋モジュール。
//
// すべてのメッセージは次の封筒（envelope）形式で送る:
// {
//   v:           プロトコルバージョン (number)
//   appVersion:  送信側アプリバージョン (string)
//   type:        メッセージ種別 (string)
//   msgId:       重複防止用の一意ID (string)
//   seq:         送信者ごとの連番 (number, 1始まり)
//   roomId:      部屋ID (string)
//   gameId:      ゲームID (string | null)
//   revision:    ホストが付与する状態リビジョン (number | null)
//   sentAt:      送信時刻 epoch ms (number)
//   payload:     種別ごとの中身 (object)
// }
//
// 受信側は封筒だけでなく、種別ごとの payload の形まで厳密に検証する。
// 検証を通らないメッセージは処理せず破棄する。

import { APP_VERSION, MAX_CHAT_LENGTH, MAX_LOG_ENTRIES, PROTOCOL_VERSION } from "./config.js";
import { newMessageId } from "./ids.js";

export const MessageType = Object.freeze({
  Hello: "hello", // guest -> host: 参加要求 {token, clientId, reconnectToken?}
  Welcome: "welcome", // host -> guest: 参加許可 {snapshot, reconnectToken}
  AuthConfirm: "auth-confirm", // guest -> host: 再接続トークン受領確認 {reconnectToken}
  AuthFinalized: "auth-finalized", // host -> guest: 認証確定応答 {}
  Reject: "reject", // host -> guest: 参加拒否 {reason}
  Intent: "intent", // guest -> host: 操作意図 {kind, ...}（ホストが検証して適用）
  IntentReject: "intent-reject", // host -> guest: 操作意図の拒否 {reason, gameId}
  Snapshot: "snapshot", // host -> guest: 状態全体 {snapshot}
  Ping: "ping", // 双方向: 生存確認 {t0}
  Pong: "pong", // 双方向: ping への応答 {t0}
  Bye: "bye", // 双方向: 明示的な退出 {}
});

const KNOWN_TYPES = new Set(Object.values(MessageType));

export const RejectReason = Object.freeze({
  VersionMismatch: "version-mismatch",
  InvalidToken: "invalid-token",
  InvalidClientId: "invalid-client-id",
  RoomFull: "room-full",
  ReconnectTokenMismatch: "reconnect-token-mismatch",
});

export const IntentRejectReason = Object.freeze({
  StaleGame: "stale-game", // リマッチ前の古い Game ID への操作
  InvalidIntent: "invalid-intent",
});

export function createEnvelope({ type, seq, roomId, gameId = null, revision = null, payload = {} }) {
  return {
    v: PROTOCOL_VERSION,
    appVersion: APP_VERSION,
    type,
    msgId: newMessageId(),
    seq,
    roomId,
    gameId,
    revision,
    sentAt: Date.now(),
    payload,
  };
}

function isNonEmptyString(value, maxLength = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

// スナップショットの形を検証する。問題があれば理由、なければ null。
export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return "snapshot-missing";
  if (!isNonNegativeInt(snapshot.revision)) return "snapshot-revision";
  if (!isNonNegativeInt(snapshot.counter)) return "snapshot-counter";
  if (!isNonEmptyString(snapshot.gameId, 64)) return "snapshot-game-id";
  if (!/^[0-9a-f]{8}$/.test(snapshot.seedFingerprint || "")) return "snapshot-seed-fingerprint";
  if (!Array.isArray(snapshot.entries) || snapshot.entries.length > MAX_LOG_ENTRIES) {
    return "snapshot-entries";
  }
  for (const entry of snapshot.entries) {
    if (!entry || typeof entry !== "object") return "snapshot-entry";
    if (!isNonNegativeInt(entry.revision)) return "snapshot-entry-revision";
    if (entry.from !== "host" && entry.from !== "guest") return "snapshot-entry-from";
    if (typeof entry.text !== "string" || entry.text.length > MAX_CHAT_LENGTH) {
      return "snapshot-entry-text";
    }
    if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) return "snapshot-entry-at";
  }
  return null;
}

// 種別ごとの payload 検証。問題があれば理由、なければ null。
function validatePayload(type, payload) {
  switch (type) {
    case MessageType.Hello:
      if (!isNonEmptyString(payload.token, 64)) return "hello-token";
      if (!isNonEmptyString(payload.clientId, 64)) return "hello-client-id";
      if (
        payload.reconnectToken !== undefined &&
        payload.reconnectToken !== null &&
        !isNonEmptyString(payload.reconnectToken, 64)
      ) {
        return "hello-reconnect-token";
      }
      return null;
    case MessageType.Welcome: {
      const problem = validateSnapshot(payload.snapshot);
      if (problem) return problem;
      if (!isNonEmptyString(payload.reconnectToken, 64)) return "welcome-reconnect-token";
      return null;
    }
    case MessageType.AuthConfirm:
      if (!isNonEmptyString(payload.reconnectToken, 64)) return "auth-confirm-token";
      return null;
    case MessageType.Reject:
      if (!Object.values(RejectReason).includes(payload.reason)) return "reject-reason";
      return null;
    case MessageType.Intent:
      if (payload.kind === "chat") {
        if (typeof payload.text !== "string" || payload.text.length > MAX_CHAT_LENGTH) {
          return "intent-chat-text";
        }
        return null;
      }
      if (payload.kind === "increment") return null;
      return "intent-kind";
    case MessageType.IntentReject:
      if (!Object.values(IntentRejectReason).includes(payload.reason)) {
        return "intent-reject-reason";
      }
      if (!isNonEmptyString(payload.gameId, 64)) return "intent-reject-game-id";
      return null;
    case MessageType.Snapshot:
      return validateSnapshot(payload.snapshot);
    case MessageType.Ping:
    case MessageType.Pong:
      if (typeof payload.t0 !== "number" || !Number.isFinite(payload.t0)) return "ping-t0";
      return null;
    case MessageType.AuthFinalized:
    case MessageType.Bye:
      return null;
    default:
      return "unknown-type";
  }
}

// 受信メッセージの検証。問題があれば理由文字列、なければ null を返す。
export function validateEnvelope(msg, expectedRoomId) {
  if (!msg || typeof msg !== "object") return "not-an-object";
  if (msg.v !== PROTOCOL_VERSION) return "protocol-version-mismatch";
  if (!isNonEmptyString(msg.appVersion, 64)) return "invalid-app-version";
  if (!KNOWN_TYPES.has(msg.type)) return "unknown-type";
  if (!isNonEmptyString(msg.msgId, 128)) return "missing-msg-id";
  if (!Number.isInteger(msg.seq) || msg.seq < 1) return "invalid-seq";
  if (!isNonEmptyString(msg.roomId, 64)) return "invalid-room-id";
  if (expectedRoomId && msg.roomId !== expectedRoomId) return "room-mismatch";
  if (msg.gameId !== null && !isNonEmptyString(msg.gameId, 64)) return "invalid-game-id";
  if (msg.revision !== null && !isNonNegativeInt(msg.revision)) return "invalid-revision";
  if (typeof msg.sentAt !== "number" || !Number.isFinite(msg.sentAt)) return "invalid-sent-at";
  if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) {
    return "invalid-payload";
  }
  const payloadProblem = validatePayload(msg.type, msg.payload);
  if (payloadProblem) return "invalid-payload:" + payloadProblem;
  // スナップショット系は封筒の gameId / revision と中身が一致すること
  if (msg.type === MessageType.Welcome || msg.type === MessageType.Snapshot) {
    if (msg.gameId !== msg.payload.snapshot.gameId) return "game-id-mismatch";
    if (msg.revision !== msg.payload.snapshot.revision) return "revision-mismatch";
  }
  return null;
}

// アプリバージョンの互換性判定（厳密化: Phase 0.1）。
// プロトコルバージョンは封筒の v で完全一致を要求し、
// アプリバージョンはメジャー.マイナーまで一致する場合のみ互換とみなす。
// パッチ違い（0.1.0 と 0.1.1）は許容する。
export function isAppVersionCompatible(theirVersion) {
  if (typeof theirVersion !== "string") return false;
  const parse = (version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    return match ? [Number(match[1]), Number(match[2])] : null;
  };
  const mine = parse(APP_VERSION);
  const theirs = parse(theirVersion);
  if (!mine || !theirs) return false;
  return mine[0] === theirs[0] && mine[1] === theirs[1];
}

// msgId による重複排除。直近 N 件だけ覚える。
export class MessageDeduper {
  constructor(capacity = 500) {
    this.capacity = capacity;
    this.seen = new Set();
    this.queue = [];
  }

  // 初めて見る msgId なら true（処理してよい）、重複なら false。
  accept(msgId) {
    if (this.seen.has(msgId)) return false;
    this.seen.add(msgId);
    this.queue.push(msgId);
    if (this.queue.length > this.capacity) {
      const old = this.queue.shift();
      this.seen.delete(old);
    }
    return true;
  }
}
