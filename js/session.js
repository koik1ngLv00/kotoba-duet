// セッション層: 役割（ホスト/ゲスト）、参加許可、再接続、
// ハートビート、ホスト権威型の状態同期を担う。
// UI（DOM）にも通信方式（PeerJS）にも直接依存しない。

import {
  AUTH_CONFIRM_RESEND_MS,
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HOST_REGISTER_TIMEOUT_MS,
  PENDING_AUTH_TTL_MS,
  STALE_AFTER_MS,
  WELCOME_TIMEOUT_MS,
} from "./config.js";
import {
  newClientId,
  newReconnectToken,
  newRoomId,
  newRoomToken,
  normalizeRoomId,
  normalizeToken,
} from "./ids.js";
import {
  IntentRejectReason,
  MessageDeduper,
  MessageType,
  RejectReason,
  createEnvelope,
  isAppVersionCompatible,
  validateEnvelope,
} from "./protocol.js";
import { HostState } from "./state.js";
import { PeerJsTransport, describeTransportError } from "./transport-peerjs.js";

const CLIENT_ID_KEY = "kotoba-duet:client-id";
const HOST_SESSION_KEY = "kotoba-duet:host-session";
const GUEST_SESSION_KEY = "kotoba-duet:guest-session";
const MAX_RECONNECT_ATTEMPTS = 12;
const MAX_PENDING_GUEST_CONNECTIONS = 4;

function storageGet(storage, key) {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function storageSet(storage, key, value) {
  try {
    storage?.setItem(key, value);
  } catch {
    /* ignore */
  }
}
function storageRemove(storage, key) {
  try {
    storage?.removeItem(key);
  } catch {
    /* ignore */
  }
}

export class Session {
  constructor({
    onUpdate = () => {},
    onLog = () => {},
    transportFactory = null,
    storage = null,
    timeouts = {},
  } = {}) {
    this.onUpdate = onUpdate;
    this.onLog = onLog;
    // 通信方式の差し替え口。既定は PeerJS 実装。
    this.transportFactory =
      transportFactory || ((handlers) => new PeerJsTransport(handlers));
    // 保存領域はプレイヤー（端末）ごとに独立させる。既定はブラウザの
    // localStorage / sessionStorage。テストでは端末ごとに注入する。
    this.localStorage = storage?.local ?? globalThis.localStorage;
    this.sessionStorage = storage?.session ?? globalThis.sessionStorage;
    this.timeouts = {
      handshakeMs: timeouts.handshakeMs ?? HANDSHAKE_TIMEOUT_MS,
      welcomeMs: timeouts.welcomeMs ?? WELCOME_TIMEOUT_MS,
      hostRegisterMs: timeouts.hostRegisterMs ?? HOST_REGISTER_TIMEOUT_MS,
      pendingAuthMs: timeouts.pendingAuthMs ?? PENDING_AUTH_TTL_MS,
      authConfirmResendMs: timeouts.authConfirmResendMs ?? AUTH_CONFIRM_RESEND_MS,
    };
    // 非同期処理の競合防止: 退出・再接続・新規開始のたびに世代を進め、
    // 古い世代の非同期完了は結果を捨てる。
    this.generation = 0;

    this.role = null; // "host" | "guest"
    this.phase = "idle";
    this.roomId = null;
    this.token = null;
    this.snapshot = null; // ホスト権威状態の最新スナップショット
    this.rttMs = null;
    this.lastSeenAt = null;
    this.reconnectAttempt = 0;
    this.errorMessage = null;

    this.clientId = storageGet(this.localStorage, CLIENT_ID_KEY) || newClientId();
    storageSet(this.localStorage, CLIENT_ID_KEY, this.clientId);

    this.transport = null;
    this.conn = null; // 相手との Connection
    this.seq = 0;
    this.deduper = new MessageDeduper();
    this.lastPeerSeq = 0;
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
    this.reconnectTimer = null;
    this.intentionalLeave = false;
    this.rejected = false;

    // ホスト専用
    this.hostState = null;
    this.guestClientId = null;
    this.guestReconnectToken = null; // 確認済みの再接続トークン
    this.pendingReconnectTokens = []; // 仮認証: 受領確認前のトークン群
    this.pendingAuthExpiresAt = null;
    this.pendingGuestConns = new Set();
    // ゲスト専用
    this.reconnectToken = null; // ホストから受け取った再接続トークン
    // 認証状態: none（未認証）/ pending-confirmation（受領確認中）/ confirmed（確定）
    this.authState = "none";
    this.authConfirmTimer = null;
    this.welcomeTimer = null;
  }

  // ---------- 公開 API ----------

  hasSavedHostSession() {
    return !!storageGet(this.sessionStorage, HOST_SESSION_KEY);
  }

  savedGuestSession() {
    try {
      const raw = storageGet(this.sessionStorage, GUEST_SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  async createRoom({ resume = false } = {}) {
    const generation = this.#reset("host");
    if (resume) {
      const saved = JSON.parse(storageGet(this.sessionStorage, HOST_SESSION_KEY));
      this.roomId = saved.roomId;
      this.token = saved.token;
      this.guestClientId = saved.guestClientId || null;
      this.guestReconnectToken = saved.guestReconnectToken || null;
      this.pendingReconnectTokens = Array.isArray(saved.pendingReconnectTokens)
        ? saved.pendingReconnectTokens
        : [];
      this.pendingAuthExpiresAt = saved.pendingAuthExpiresAt || null;
      this.hostState = HostState.restoreForHost(saved.state);
      this.log("保存された部屋を復旧します: " + this.roomId);
    } else {
      this.roomId = newRoomId();
      this.token = newRoomToken();
      this.hostState = new HostState();
    }
    this.snapshot = this.hostState.snapshot();
    this.phase = "host-registering";
    this.emit();

    // 非同期処理ごとに対象 transport を保持する。古い世代の完了処理が
    // 現在有効な transport（新しい部屋など）を閉じないため。
    const transport = this.transportFactory({
      onStatus: (s) => {
        if (this.transport === transport) this.log("通信状態: " + s);
      },
      onGuestConnection: (conn) => {
        if (this.transport === transport && generation === this.generation) {
          this.#handleGuestConnection(conn);
        } else {
          conn.close();
        }
      },
      onError: (err) => {
        if (this.transport === transport) {
          this.log("通信エラー: " + describeTransportError(err), "error");
        }
      },
    });
    this.transport = transport;

    // 再読み込み直後は旧登録が残っている場合があるため数回リトライする
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await transport.host(this.roomId, this.timeouts.hostRegisterMs);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.type !== "unavailable-id") break;
        this.log("Room ID の解放待ち… (" + (attempt + 1) + "/5)");
        await new Promise((r) => setTimeout(r, 2000));
        if (generation !== this.generation) return; // 退出・再開始済み
      }
    }
    if (generation !== this.generation) {
      // 登録待ちの間に退出・再開始していた。自分の transport だけを閉じ、
      // 現在有効な transport（新しい部屋）には触れない。
      transport.close();
      return;
    }
    if (lastErr) {
      this.phase = "error";
      this.errorMessage = describeTransportError(lastErr);
      this.emit();
      throw lastErr;
    }

    this.phase = "host-waiting";
    this.#saveHostSession();
    this.log("部屋を作成しました: " + this.roomId);
    this.emit();
  }

  async joinRoom(roomId, token) {
    const generation = this.#reset("guest");
    this.roomId = normalizeRoomId(roomId);
    this.token = normalizeToken(token);
    if (!this.roomId || !this.token) {
      throw new Error("Room ID と Room Token の両方が必要です");
    }
    // 同じ部屋への再参加なら、保存済みの再接続トークンを引き継ぐ
    const saved = this.savedGuestSession();
    if (saved && saved.roomId === this.roomId && saved.token === this.token) {
      this.reconnectToken = saved.reconnectToken || null;
    }
    this.#saveGuestSession();
    await this.#connectAsGuest(generation);
  }

  #saveGuestSession() {
    if (this.role !== "guest") return;
    storageSet(
      this.sessionStorage,
      GUEST_SESSION_KEY,
      JSON.stringify({
        roomId: this.roomId,
        token: this.token,
        reconnectToken: this.reconnectToken,
      })
    );
  }

  sendChat(text) {
    this.#sendIntent({ kind: "chat", text });
  }

  incrementCounter() {
    this.#sendIntent({ kind: "increment" });
  }

  // ホスト専用: リマッチ（Game ID / Game Seed を更新）
  newGame() {
    if (this.role !== "host") return;
    this.snapshot = this.hostState.newGame();
    this.#saveHostSession();
    this.#broadcastSnapshot();
    this.log("新しいゲームを開始しました: " + this.snapshot.gameId);
    this.emit();
  }

  // ホスト専用: ゲスト枠を空けて別の相手を受け入れる
  resetGuestSlot() {
    if (this.role !== "host") return;
    if (this.conn) {
      this.#send(this.conn, MessageType.Bye, {});
      const conn = this.conn;
      this.conn = null;
      setTimeout(() => conn.close(), 200);
    }
    this.guestClientId = null;
    this.guestReconnectToken = null;
    this.pendingReconnectTokens = [];
    this.pendingAuthExpiresAt = null;
    // 別プレイヤーへの交代: ゲーム状態・チャット履歴・秘密情報（Seed）を初期化する
    this.snapshot = this.hostState.newGame();
    // Room Token を更新し、古い招待リンクを無効化する
    this.token = newRoomToken();
    this.phase = "host-waiting";
    this.#saveHostSession();
    this.log("ゲスト枠をリセットし、Room Token を更新しました（古い招待リンクは無効です）");
    this.emit();
  }

  leave() {
    this.generation += 1; // 進行中の非同期処理を無効化
    this.intentionalLeave = true;
    this.#stopTimers();
    if (this.conn?.open) this.#send(this.conn, MessageType.Bye, {});
    this.conn?.close();
    this.conn = null;
    for (const pending of this.pendingGuestConns) pending.close();
    this.pendingGuestConns.clear();
    this.transport?.close();
    this.transport = null;
    if (this.role === "host") storageRemove(this.sessionStorage, HOST_SESSION_KEY);
    if (this.role === "guest") storageRemove(this.sessionStorage, GUEST_SESSION_KEY);
    // ロビーへ戻れるよう、部屋に関する状態をすべて初期化する
    this.role = null;
    this.roomId = null;
    this.token = null;
    this.snapshot = null;
    this.hostState = null;
    this.guestClientId = null;
    this.guestReconnectToken = null;
    this.pendingReconnectTokens = [];
    this.pendingAuthExpiresAt = null;
    this.reconnectToken = null;
    this.authState = "none";
    this.rttMs = null;
    this.phase = "closed";
    this.log("退出しました");
    this.emit();
  }

  // ページが閉じられた／再読み込みされた状態を再現する。
  // 保存済みセッションは消さず、相手へ Bye も送らない。
  dispose() {
    this.generation += 1;
    this.intentionalLeave = true;
    this.#stopTimers();
    this.conn?.close();
    this.conn = null;
    for (const pending of this.pendingGuestConns) pending.close();
    this.pendingGuestConns.clear();
    this.transport?.close();
    this.transport = null;
    this.phase = "closed";
    this.emit();
  }

  view() {
    return {
      role: this.role,
      phase: this.phase,
      roomId: this.roomId,
      token: this.role === "host" ? this.token : null,
      snapshot: this.snapshot,
      guestPresent: this.role === "host" ? !!this.conn?.open : null,
      guestReserved: this.role === "host" ? !!this.guestClientId : null,
      rttMs: this.rttMs,
      lastSeenAt: this.lastSeenAt,
      reconnectAttempt: this.reconnectAttempt,
      errorMessage: this.errorMessage,
      authState:
        this.role === "host"
          ? this.guestReconnectToken
            ? "confirmed"
            : this.pendingReconnectTokens.length > 0
              ? "pending-confirmation"
              : "none"
          : this.authState,
    };
  }

  // ---------- 内部処理 ----------

  #reset(role) {
    this.generation += 1;
    this.#stopTimers();
    this.transport?.close();
    for (const pending of this.pendingGuestConns) pending.close();
    this.pendingGuestConns.clear();
    this.role = role;
    this.phase = "idle";
    this.roomId = null;
    this.token = null;
    this.snapshot = null;
    this.rttMs = null;
    this.lastSeenAt = null;
    this.reconnectAttempt = 0;
    this.errorMessage = null;
    this.conn = null;
    this.seq = 0;
    this.deduper = new MessageDeduper();
    this.lastPeerSeq = 0;
    this.intentionalLeave = false;
    this.rejected = false;
    this.hostState = null;
    this.guestClientId = null;
    this.guestReconnectToken = null;
    this.pendingReconnectTokens = [];
    this.pendingAuthExpiresAt = null;
    this.reconnectToken = null;
    this.authState = "none";
    return this.generation;
  }

  emit() {
    this.onUpdate(this.view());
  }

  log(text, kind = "info") {
    this.onLog(text, kind);
  }

  #send(conn, type, payload, revision = null) {
    this.seq += 1;
    const envelope = createEnvelope({
      type,
      seq: this.seq,
      roomId: this.roomId,
      gameId: this.snapshot?.gameId ?? null,
      revision,
      payload,
    });
    return conn.send(envelope);
  }

  // 受信封筒の共通検証。処理してよければ true。
  #acceptIncoming(msg) {
    const problem = validateEnvelope(msg, this.roomId);
    if (problem) {
      this.log("不正なメッセージを破棄: " + problem, "error");
      return false;
    }
    if (!this.deduper.accept(msg.msgId)) {
      this.log("重複メッセージを破棄: " + msg.type);
      return false;
    }
    if (this.lastPeerSeq && msg.seq > this.lastPeerSeq + 1) {
      this.log("メッセージの欠落の可能性: seq " + this.lastPeerSeq + " -> " + msg.seq, "error");
    }
    this.lastPeerSeq = Math.max(this.lastPeerSeq, msg.seq);
    this.lastSeenAt = Date.now();
    return true;
  }

  // ----- ホスト側 -----

  #handleGuestConnection(conn) {
    if (this.pendingGuestConns.size >= MAX_PENDING_GUEST_CONNECTIONS) {
      this.log("認証待ち接続が多すぎるため拒否します", "error");
      conn.close();
      return;
    }
    this.pendingGuestConns.add(conn);
    this.log("接続要求を受信（認証待ち）");
    let authenticated = false;

    const timer = setTimeout(() => {
      if (!authenticated) {
        this.log("認証タイムアウトのため接続を閉じます", "error");
        conn.close();
      }
    }, this.timeouts.handshakeMs);

    conn.onMessage = (msg) => {
      if (!authenticated) {
        if (!this.#acceptIncoming(msg) || msg.type !== MessageType.Hello) {
          conn.close();
          return;
        }
        const reason = this.#checkHello(msg);
        if (reason) {
          this.log("参加を拒否: " + reason, "error");
          this.#send(conn, MessageType.Reject, { reason });
          setTimeout(() => conn.close(), 300);
          return;
        }
        authenticated = true;
        clearTimeout(timer);
        this.pendingGuestConns.delete(conn);
        this.#acceptGuest(conn, msg.payload.clientId, msg.payload.reconnectToken || null);
        return;
      }
      this.#handleGuestMessage(conn, msg);
    };

    conn.onClose = (reason) => {
      clearTimeout(timer);
      this.pendingGuestConns.delete(conn);
      if (this.conn === conn) {
        this.conn = null;
        this.phase = "host-waiting";
        this.#stopHeartbeat();
        this.log("ゲストが切断しました (" + reason + ")。同じゲストの再接続を待っています");
        this.emit();
      }
    };
  }

  #checkHello(msg) {
    if (!isAppVersionCompatible(msg.appVersion)) return RejectReason.VersionMismatch;
    if (normalizeToken(msg.payload.token) !== this.token) return RejectReason.InvalidToken;
    const clientId = msg.payload.clientId;
    if (typeof clientId !== "string" || !clientId) return RejectReason.InvalidClientId;
    // 3人目防止: ゲスト枠が埋まっていて、別クライアントなら拒否。
    if (this.guestClientId && this.guestClientId !== clientId) return RejectReason.RoomFull;
    if (this.guestClientId === clientId) {
      if (this.guestReconnectToken) {
        // 確認済みトークンがある場合は一致を必須とし、なりすましを防ぐ
        if (msg.payload.reconnectToken !== this.guestReconnectToken) {
          return RejectReason.ReconnectTokenMismatch;
        }
      } else if (this.pendingReconnectTokens.length > 0) {
        // 仮認証中: 初回 Welcome が届かずトークン未取得のゲストが
        // 期限内に再参加した場合は、再発行して復旧を許可する。
        // 期限切れの場合はホストによるゲスト枠リセットが必要。
        if (Date.now() > (this.pendingAuthExpiresAt || 0)) {
          return RejectReason.ReconnectTokenMismatch;
        }
      }
    }
    return null;
  }

  #acceptGuest(conn, clientId, presentedToken = null) {
    const isReconnect = this.guestClientId === clientId;
    if (this.conn && this.conn !== conn) {
      const old = this.conn;
      this.conn = conn; // 先に差し替え、旧接続の onClose で状態を戻さない
      old.close();
    } else {
      this.conn = conn;
    }
    this.guestClientId = clientId;
    // 仮認証の状態遷移:
    // - 確認済みトークンあり: それをそのまま使う
    // - 提示トークンが仮認証中トークンと一致: 受領が証明されたので確認済みに昇格
    // - それ以外（初回、または Welcome 喪失で未取得）: 新しい仮認証トークンを発行
    //   旧仮トークンも期限内は有効なまま残し、行き違いでも復旧できるようにする
    let tokenToSend;
    if (this.guestReconnectToken) {
      tokenToSend = this.guestReconnectToken;
    } else if (presentedToken && this.pendingReconnectTokens.includes(presentedToken)) {
      this.guestReconnectToken = presentedToken;
      this.pendingReconnectTokens = [];
      this.pendingAuthExpiresAt = null;
      tokenToSend = presentedToken;
      this.log("再接続トークンの受領を確認しました（仮認証→確認済み）");
    } else {
      tokenToSend = newReconnectToken();
      if (this.pendingReconnectTokens.length === 0) {
        this.pendingAuthExpiresAt = Date.now() + this.timeouts.pendingAuthMs;
      }
      this.pendingReconnectTokens.push(tokenToSend);
      if (this.pendingReconnectTokens.length > 5) this.pendingReconnectTokens.shift();
    }
    this.phase = "host-connected";
    this.lastSeenAt = Date.now();
    this.snapshot = this.hostState.snapshot();
    this.#send(
      conn,
      MessageType.Welcome,
      { snapshot: this.snapshot, reconnectToken: tokenToSend },
      this.snapshot.revision
    );
    this.#saveHostSession();
    this.#startHeartbeat();
    this.log(isReconnect ? "ゲストが再接続しました" : "ゲストが参加しました");
    this.emit();
  }

  #handleGuestMessage(conn, msg) {
    // 現在有効な接続以外（置き換えられた旧接続など）からの操作は拒否する
    if (conn !== this.conn) {
      this.log("有効でない接続からのメッセージを破棄: " + msg?.type, "error");
      return;
    }
    if (!this.#acceptIncoming(msg)) return;
    // 仮認証中でも、接続が生きて活動している間は期限を延長する。
    // 受領確認が届かないままプレイを続け、期限経過後の切断で
    // 再接続できなくなる事象を防ぐ（切断後は最後の活動から期限が数えられる）。
    if (this.pendingReconnectTokens.length > 0) {
      this.pendingAuthExpiresAt = Date.now() + this.timeouts.pendingAuthMs;
    }
    switch (msg.type) {
      case MessageType.AuthConfirm: {
        const token = msg.payload.reconnectToken;
        if (this.guestReconnectToken && token === this.guestReconnectToken) {
          // 既に確認済み。確定応答を再送する（冪等）。
          this.#send(conn, MessageType.AuthFinalized, {});
        } else if (this.pendingReconnectTokens.includes(token)) {
          this.guestReconnectToken = token;
          this.pendingReconnectTokens = [];
          this.pendingAuthExpiresAt = null;
          this.#saveHostSession();
          this.log("再接続トークンの受領を確認しました（仮認証→確認済み）");
          this.#send(conn, MessageType.AuthFinalized, {});
          this.emit();
        } else {
          this.log("不明な再接続トークンの受領確認を破棄", "error");
        }
        break;
      }
      case MessageType.Intent: {
        // リマッチ前の古い Game ID への操作は新しいゲームへ適用しない
        if (msg.gameId !== this.hostState.gameId) {
          this.log(
            "古いゲームへの操作を拒否: " + msg.gameId + " (現在 " + this.hostState.gameId + ")",
            "error"
          );
          this.#send(conn, MessageType.IntentReject, {
            reason: IntentRejectReason.StaleGame,
            gameId: this.hostState.gameId,
          });
          break;
        }
        const snapshot = this.hostState.applyIntent("guest", msg.payload);
        if (snapshot) {
          this.snapshot = snapshot;
          this.#saveHostSession();
          this.#broadcastSnapshot();
          this.emit();
        } else {
          this.log("不正な操作意図を拒否", "error");
          this.#send(conn, MessageType.IntentReject, {
            reason: IntentRejectReason.InvalidIntent,
            gameId: this.hostState.gameId,
          });
        }
        break;
      }
      case MessageType.Ping:
        this.#send(conn, MessageType.Pong, { t0: msg.payload.t0 });
        break;
      case MessageType.Pong:
        this.rttMs = Date.now() - msg.payload.t0;
        this.emit();
        break;
      case MessageType.Bye:
        this.log("ゲストが退出しました。ゲスト枠を空け、ゲーム状態を初期化します");
        this.guestClientId = null;
        this.guestReconnectToken = null;
        this.pendingReconnectTokens = [];
        this.pendingAuthExpiresAt = null;
        // 次のゲストは別プレイヤーとして扱い、履歴・状態を引き継がない
        this.snapshot = this.hostState.newGame();
        this.#saveHostSession();
        conn.close();
        break;
      default:
        this.log("想定外のメッセージ: " + msg.type, "error");
    }
  }

  #broadcastSnapshot() {
    if (this.conn?.open) {
      this.#send(this.conn, MessageType.Snapshot, { snapshot: this.snapshot }, this.snapshot.revision);
    }
  }

  #saveHostSession() {
    if (this.role !== "host") return;
    storageSet(
      this.sessionStorage,
      HOST_SESSION_KEY,
      JSON.stringify({
        roomId: this.roomId,
        token: this.token,
        guestClientId: this.guestClientId,
        guestReconnectToken: this.guestReconnectToken,
        pendingReconnectTokens: this.pendingReconnectTokens,
        pendingAuthExpiresAt: this.pendingAuthExpiresAt,
        state: this.hostState.serializeForHost(),
      })
    );
  }

  // ----- ゲスト側 -----

  async #connectAsGuest(generation = this.generation) {
    this.phase = this.reconnectAttempt > 0 ? "guest-reconnecting" : "guest-connecting";
    this.emit();

    this.transport?.close();
    const transport = this.transportFactory({
      onStatus: (s) => {
        if (this.transport === transport) this.log("通信状態: " + s);
      },
      onError: (err) => {
        if (this.transport === transport) {
          this.log("通信エラー: " + describeTransportError(err), "error");
        }
      },
    });
    this.transport = transport;

    let conn;
    try {
      conn = await transport.join(this.roomId);
    } catch (err) {
      if (generation !== this.generation) return; // 退出・再開始済み
      this.log("接続失敗: " + describeTransportError(err), "error");
      this.#scheduleReconnect(generation);
      return;
    }
    if (generation !== this.generation) {
      // 接続待ちの間に退出・再開始していた。自分の接続と transport だけを
      // 閉じ、現在有効な transport には触れない。
      conn.close();
      transport.close();
      return;
    }

    this.conn = conn;
    conn.onMessage = (msg) => this.#handleHostMessage(conn, msg);
    conn.onClose = (reason) => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.#stopHeartbeat();
      this.#clearWelcomeTimer();
      this.#clearAuthConfirmTimer();
      if (this.intentionalLeave || this.rejected) return;
      if (generation !== this.generation) return;
      this.log("ホストとの接続が切れました (" + reason + ")");
      this.#scheduleReconnect(generation);
    };

    this.#send(conn, MessageType.Hello, {
      token: this.token,
      clientId: this.clientId,
      reconnectToken: this.reconnectToken,
    });
    this.log("ホストへ参加要求を送信しました");

    // Welcome 待機タイムアウト: 応答のないホストに張り付かない
    this.#clearWelcomeTimer();
    this.welcomeTimer = setTimeout(() => {
      if (generation !== this.generation || this.conn !== conn) return;
      if (this.phase === "guest-connected") return;
      this.log("ホストからの応答がありません。再接続を試みます", "error");
      conn.close(); // onClose 経由で再接続へ
    }, this.timeouts.welcomeMs);
  }

  #sendAuthConfirm(conn) {
    this.#send(conn, MessageType.AuthConfirm, {
      reconnectToken: this.reconnectToken,
    });
  }

  #clearAuthConfirmTimer() {
    if (this.authConfirmTimer) clearInterval(this.authConfirmTimer);
    this.authConfirmTimer = null;
  }

  #clearWelcomeTimer() {
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.welcomeTimer = null;
  }

  #handleHostMessage(conn, msg) {
    // 現在有効な接続以外からのメッセージは処理しない
    if (conn !== this.conn) {
      this.log("有効でない接続からのメッセージを破棄: " + msg?.type, "error");
      return;
    }
    if (!this.#acceptIncoming(msg)) return;
    switch (msg.type) {
      case MessageType.Welcome: {
        this.#clearWelcomeTimer();
        if (!isAppVersionCompatible(msg.appVersion)) {
          this.rejected = true;
          this.phase = "error";
          this.errorMessage =
            "アプリのバージョンが相手と合いません。両者ともページを再読み込みしてください。";
          this.log(this.errorMessage, "error");
          this.emit();
          break;
        }
        this.snapshot = msg.payload.snapshot;
        // 再接続トークンを受け取り、次回以降の再接続に使う
        this.reconnectToken = msg.payload.reconnectToken;
        this.#saveGuestSession();
        // トークン受領をホストへ確認し、認証確定応答が来るまで再送する。
        // 確定応答を受け取るまでは「受領確認中」状態として扱う。
        this.authState = "pending-confirmation";
        this.#sendAuthConfirm(conn);
        this.#clearAuthConfirmTimer();
        this.authConfirmTimer = setInterval(() => {
          if (this.conn === conn && this.authState === "pending-confirmation") {
            this.#sendAuthConfirm(conn);
          }
        }, this.timeouts.authConfirmResendMs);
        this.phase = "guest-connected";
        this.reconnectAttempt = 0;
        this.#startHeartbeat();
        this.log("参加が許可されました（revision " + this.snapshot.revision + "）");
        this.emit();
        break;
      }
      case MessageType.Reject: {
        this.#clearWelcomeTimer();
        this.rejected = true;
        const reasons = {
          "invalid-token": "Room Token が違います。招待リンクを確認してください。",
          "room-full": "この部屋には既に2人います（3人目は参加できません）。",
          "version-mismatch": "アプリのバージョンが相手と合いません。両者ともページを再読み込みしてください。",
          "reconnect-token-mismatch":
            "再接続の資格情報が一致しません。ホストにゲスト枠のリセットと新しい招待リンクを依頼してください。",
        };
        this.phase = "error";
        this.errorMessage = reasons[msg.payload.reason] || "参加が拒否されました: " + msg.payload.reason;
        this.log(this.errorMessage, "error");
        this.emit();
        break;
      }
      case MessageType.AuthFinalized:
        this.authState = "confirmed";
        this.#clearAuthConfirmTimer();
        this.log("認証が確定しました");
        this.emit();
        break;
      case MessageType.IntentReject:
        this.log(
          msg.payload.reason === IntentRejectReason.StaleGame
            ? "操作が拒否されました（ゲームが更新されています）。最新の盤面で操作してください"
            : "操作が拒否されました",
          "error"
        );
        break;
      case MessageType.Snapshot: {
        const incoming = msg.payload.snapshot;
        if (this.snapshot && incoming.revision < this.snapshot.revision) {
          this.log("古いスナップショットを破棄: revision " + incoming.revision);
          return;
        }
        this.snapshot = incoming;
        this.emit();
        break;
      }
      case MessageType.Ping:
        this.#send(conn, MessageType.Pong, { t0: msg.payload.t0 });
        break;
      case MessageType.Pong:
        this.rttMs = Date.now() - msg.payload.t0;
        this.emit();
        break;
      case MessageType.Bye:
        this.#clearWelcomeTimer();
        this.log("ホストが部屋を閉じました");
        this.intentionalLeave = true; // 自動再接続しない
        this.phase = "closed";
        this.emit();
        break;
      default:
        this.log("想定外のメッセージ: " + msg.type, "error");
    }
  }

  #scheduleReconnect(generation = this.generation) {
    if (this.intentionalLeave || this.rejected) return;
    if (generation !== this.generation) return;
    this.reconnectAttempt += 1;
    if (this.reconnectAttempt > MAX_RECONNECT_ATTEMPTS) {
      this.phase = "error";
      this.errorMessage =
        "再接続できませんでした。ホストが部屋を開いているか確認し、ページを再読み込みしてください。";
      this.emit();
      return;
    }
    const delay = Math.min(1000 * 2 ** (this.reconnectAttempt - 1), 15000);
    this.phase = "guest-reconnecting";
    this.log("再接続を試みます (" + this.reconnectAttempt + "回目, " + Math.round(delay / 1000) + "秒後)");
    this.emit();
    this.reconnectTimer = setTimeout(() => {
      if (generation === this.generation) this.#connectAsGuest(generation);
    }, delay);
  }

  // ----- 共通 -----

  #sendIntent(intent) {
    if (this.role === "host") {
      const snapshot = this.hostState.applyIntent("host", intent);
      if (snapshot) {
        this.snapshot = snapshot;
        this.#saveHostSession();
        this.#broadcastSnapshot();
        this.emit();
      }
      return;
    }
    if (this.role === "guest" && this.conn?.open) {
      this.#send(this.conn, MessageType.Intent, intent);
    } else {
      this.log("未接続のため送信できません", "error");
    }
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.conn?.open) this.#send(this.conn, MessageType.Ping, { t0: Date.now() });
    }, HEARTBEAT_INTERVAL_MS);
    this.watchdogTimer = setInterval(() => {
      if (!this.conn?.open || !this.lastSeenAt) return;
      if (Date.now() - this.lastSeenAt > STALE_AFTER_MS) {
        this.log("相手からの応答がありません。接続をリセットします", "error");
        this.lastSeenAt = Date.now(); // 連発防止
        this.conn.close(); // onClose 経由で再接続／待機へ遷移
      }
    }, 1000);
  }

  #stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
  }

  #stopTimers() {
    this.#stopHeartbeat();
    this.#clearWelcomeTimer();
    this.#clearAuthConfirmTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
