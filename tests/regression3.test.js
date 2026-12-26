// Phase 0.1.2: 認証確定応答・受領確認再送・仮認証期限の活動延長への回帰テスト
import { test } from "node:test";
import assert from "node:assert/strict";

import { Session } from "../js/session.js";

class FakeConnection {
  constructor(id, network) {
    this.id = id;
    this.network = network;
    this.open = true;
    this.onMessage = null;
    this.onClose = null;
    this.other = null;
    this.closed = false;
  }
  send(obj) {
    if (!this.open) return false;
    if (this.network.dropAllOfType === obj.type) return true;
    if (this.network.dropFirstOfType === obj.type && !this.network.dropped) {
      this.network.dropped = true;
      return true;
    }
    const copy = structuredClone(obj);
    queueMicrotask(() => {
      if (this.other?.open) this.other.onMessage?.(copy);
    });
    return true;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    const other = this.other;
    queueMicrotask(() => {
      this.onClose?.("closed");
      if (other && !other.closed) {
        other.closed = true;
        other.open = false;
        other.onClose?.("closed");
      }
    });
  }
}

function makeNetwork(options = {}) {
  const network = { hosts: new Map(), dropped: false, ...options };
  let counter = 0;
  return (handlers) => ({
    async host(roomId) {
      if (network.hosts.has(roomId)) {
        throw Object.assign(new Error("taken"), { type: "unavailable-id" });
      }
      network.hosts.set(roomId, handlers);
      this.roomId = roomId;
    },
    async join(roomId) {
      const hostHandlers = network.hosts.get(roomId);
      if (!hostHandlers) {
        throw Object.assign(new Error("no room"), { type: "peer-unavailable" });
      }
      counter += 1;
      const guestSide = new FakeConnection("host", network);
      const hostSide = new FakeConnection("guest-" + counter, network);
      guestSide.other = hostSide;
      hostSide.other = guestSide;
      queueMicrotask(() => hostHandlers.onGuestConnection(hostSide));
      return guestSide;
    },
    close() {
      if (this.roomId) network.hosts.delete(this.roomId);
    },
  });
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makePlayer(factory, options = {}) {
  return new Session({
    transportFactory: factory,
    storage: { local: makeStorage(), session: makeStorage() },
    timeouts: options.timeouts || {},
  });
}

async function until(predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("until: timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("受領確認が1通落ちても再送で認証が確定する", async () => {
  const factory = makeNetwork({ dropFirstOfType: "auth-confirm" });
  const host = makePlayer(factory);
  const guest = makePlayer(factory, { timeouts: { authConfirmResendMs: 100 } });
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.authState === "confirmed");
    assert.equal(host.view().authState, "confirmed");
    assert.equal(guest.view().authState, "confirmed");
    assert.equal(host.pendingReconnectTokens.length, 0);
  } finally {
    guest.leave();
    host.leave();
  }
});

test("認証確定応答が1通落ちても、受領確認の再送で確定する", async () => {
  const factory = makeNetwork({ dropFirstOfType: "auth-finalized" });
  const host = makePlayer(factory);
  const guest = makePlayer(factory, { timeouts: { authConfirmResendMs: 100 } });
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    // ホスト側は確定済みだが、応答喪失でゲストはまだ確認中
    await until(() => host.guestReconnectToken !== null);
    await until(() => guest.authState === "confirmed");
  } finally {
    guest.leave();
    host.leave();
  }
});

test("受領確認が届かないまま期限を過ぎても、活動中は期限が延長され再接続できる", async () => {
  const factory = makeNetwork({ dropAllOfType: "auth-confirm" });
  const host = makePlayer(factory, { timeouts: { pendingAuthMs: 1500 } });
  const guest = makePlayer(factory, { timeouts: { authConfirmResendMs: 100 } });
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    assert.equal(guest.authState, "pending-confirmation");

    // 当初の仮認証期限（1.5秒）を過ぎるまで、活動しながらプレイを続ける
    await sleep(1000);
    guest.sendChat("プレイ中1");
    await sleep(1000);
    guest.sendChat("プレイ中2");
    await until(() => host.snapshot.entries.length === 2);
    assert.equal(host.guestReconnectToken, null); // まだ仮認証

    // 切断後、最後の活動から期限内（再接続は約1秒後）に再接続できる
    guest.conn.close();
    await until(() => guest.phase === "guest-connected", 10000);
    // 仮トークン提示により確認済みに昇格する
    await until(() => host.guestReconnectToken !== null);
    assert.equal(host.snapshot.entries.length, 2);
  } finally {
    guest.leave();
    host.leave();
  }
});
