// PeerJS (WebRTC + PeerJS Cloud シグナリング) による通信実装。
//
// セッション層（session.js）はこのモジュールの公開インターフェースだけに
// 依存する。将来 Trystero や手動シグナリング等へ移行する場合は、
// 同じ形のモジュールに差し替える。
//
// インターフェース:
//   new PeerJsTransport({ onStatus, onGuestConnection, onError })
//   transport.host(roomId)  -> Promise<void>  部屋登録完了で解決
//   transport.join(roomId)  -> Promise<Connection>  データチャネル開通で解決
//   transport.close()
// Connection:
//   conn.id / conn.send(obj) / conn.close()
//   conn.onMessage = (obj) => {} / conn.onClose = (reason) => {}

import { HOST_REGISTER_TIMEOUT_MS, PEER_ID_PREFIX } from "./config.js";

const JOIN_TIMEOUT_MS = 20000;

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

function peerIdForRoom(roomId) {
  return PEER_ID_PREFIX + roomId.toLowerCase();
}

class PeerJsConnection {
  constructor(rawConn) {
    this.raw = rawConn;
    this.id = rawConn.peer;
    this.onMessage = null;
    this.onClose = null;
    this.closed = false;

    rawConn.on("data", (data) => {
      if (this.onMessage) this.onMessage(data);
    });
    rawConn.on("close", () => this.#handleClose("closed"));
    rawConn.on("error", (err) => this.#handleClose("error:" + (err?.type || "unknown")));
    // ICE の切断も検知する（close イベントが来ない環境向け）
    const pc = rawConn.peerConnection;
    if (pc) {
      pc.addEventListener("iceconnectionstatechange", () => {
        if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
          this.#handleClose("ice-" + pc.iceConnectionState);
        }
      });
    }
  }

  get open() {
    return !this.closed && this.raw.open;
  }

  send(obj) {
    if (!this.open) return false;
    try {
      this.raw.send(obj);
      return true;
    } catch {
      return false;
    }
  }

  close() {
    try {
      this.raw.close();
    } catch {
      /* ignore */
    }
    this.#handleClose("local-close");
  }

  #handleClose(reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose(reason);
  }
}

export class PeerJsTransport {
  constructor({ onStatus = () => {}, onGuestConnection = () => {}, onError = () => {} } = {}) {
    this.onStatus = onStatus;
    this.onGuestConnection = onGuestConnection;
    this.onError = onError;
    this.peer = null;
  }

  #createPeer(id) {
    if (typeof window === "undefined" || typeof window.Peer !== "function") {
      throw new Error("PeerJS が読み込まれていません（ネットワーク接続を確認してください）");
    }
    const peer = id
      ? new window.Peer(id, { config: { iceServers: ICE_SERVERS } })
      : new window.Peer({ config: { iceServers: ICE_SERVERS } });

    peer.on("disconnected", () => {
      // シグナリングサーバーとの接続が切れた。確立済みの
      // データチャネルは生きている場合がある。再登録を試みる。
      this.onStatus("signaling-disconnected");
      try {
        peer.reconnect();
      } catch {
        /* ignore */
      }
    });
    peer.on("close", () => this.onStatus("signaling-closed"));
    return peer;
  }

  // ホストとして部屋を登録する。Room ID が使用中なら
  // { type: "unavailable-id" } で reject する。
  host(roomId, timeoutMs = HOST_REGISTER_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const peer = this.#createPeer(peerIdForRoom(roomId));
      this.peer = peer;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { peer.destroy(); } catch { /* ignore */ }
          if (this.peer === peer) this.peer = null;
          reject(Object.assign(new Error("ホスト登録タイムアウト"), { type: "timeout" }));
        }
      }, timeoutMs);

      peer.on("open", () => {
        clearTimeout(timer);
        this.onStatus("host-registered");
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      peer.on("connection", (rawConn) => {
        const conn = new PeerJsConnection(rawConn);
        if (rawConn.open) {
          this.onGuestConnection(conn);
        } else {
          rawConn.on("open", () => this.onGuestConnection(conn));
        }
      });
      peer.on("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.onError(err);
        }
      });
    });
  }

  // ゲストとして部屋へ接続する。データチャネル開通で解決する。
  join(roomId, timeoutMs = JOIN_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const peer = this.#createPeer(null);
      this.peer = peer;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error("接続タイムアウト"), { type: "timeout" }));
        }
      }, timeoutMs);

      peer.on("open", () => {
        this.onStatus("guest-registered");
        const rawConn = peer.connect(peerIdForRoom(roomId), { reliable: true });
        const conn = new PeerJsConnection(rawConn);
        rawConn.on("open", () => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            resolve(conn);
          }
        });
      });
      peer.on("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.onError(err);
        }
      });
    });
  }

  close() {
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        /* ignore */
      }
      this.peer = null;
    }
  }
}

// PeerJS のエラー種別を日本語の説明に変換する。
export function describeTransportError(err) {
  const type = err?.type || "";
  switch (type) {
    case "peer-unavailable":
      return "部屋が見つかりません。ホストが部屋を開いているか、Room ID が正しいか確認してください。";
    case "unavailable-id":
      return "この Room ID は使用中です。少し待ってから再試行するか、新しい部屋を作ってください。";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "シグナリングサーバー（PeerJS Cloud）に接続できません。ネットワークを確認してください。";
    case "browser-incompatible":
      return "このブラウザは WebRTC に対応していません。";
    case "ssl-unavailable":
      return "HTTPS で開く必要があります。";
    case "timeout":
      return "接続がタイムアウトしました。相手のネットワーク環境（NAT）によっては直接接続できない場合があります。";
    default:
      return "通信エラー: " + (err?.message || type || "不明");
  }
}
