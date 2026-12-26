import { test } from "node:test";
import assert from "node:assert/strict";

import { Session } from "../js/session.js";

// ---- 偽の通信ネットワーク（PeerJS の代わり） ----
// ホスト登録と接続ペアの受け渡しだけを再現し、セッション層の
// ハンドシェイク・拒否・再接続ロジックを検証する。

class FakeConnection {
  constructor(id) {
    this.id = id;
    this.open = true;
    this.onMessage = null;
    this.onClose = null;
    this.other = null;
    this.closed = false;
  }
  send(obj) {
    if (!this.open) return false;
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

function makeNetwork() {
  const hosts = new Map(); // roomId -> handlers
  let counter = 0;
  const factory = (handlers) => ({
    async host(roomId) {
      if (hosts.has(roomId)) {
        throw Object.assign(new Error("taken"), { type: "unavailable-id" });
      }
      hosts.set(roomId, handlers);
      this.roomId = roomId;
    },
    async join(roomId) {
      const hostHandlers = hosts.get(roomId);
      if (!hostHandlers) {
        throw Object.assign(new Error("no room"), { type: "peer-unavailable" });
      }
      counter += 1;
      const guestSide = new FakeConnection("host");
      const hostSide = new FakeConnection("guest-" + counter);
      guestSide.other = hostSide;
      hostSide.other = guestSide;
      queueMicrotask(() => hostHandlers.onGuestConnection(hostSide));
      return guestSide;
    },
    close() {
      if (this.roomId) hosts.delete(this.roomId);
    },
  });
  return factory;
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

// 保存領域はプレイヤーごとに注入して独立させる（Phase 0.1 修正10）
function makeSession(factory, storage) {
  return new Session({
    transportFactory: factory,
    storage: storage || { local: makeStorage(), session: makeStorage() },
  });
}

async function until(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("until: timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("ホスト作成→ゲスト参加→双方向メッセージとカウンター同期", async () => {
  const factory = makeNetwork();
  const host = makeSession(factory);
  const guest = makeSession(factory);
  try {
    await host.createRoom();
    assert.equal(host.phase, "host-waiting");

    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    await until(() => host.phase === "host-connected");
    assert.equal(guest.snapshot.gameId, host.snapshot.gameId);

    guest.sendChat("ゲストからこんにちは");
    await until(() => host.snapshot.entries.length === 1);
    await until(() => guest.snapshot.entries.length === 1);

    host.sendChat("ホストからやあ");
    await until(() => guest.snapshot.entries.length === 2);
    assert.equal(guest.snapshot.revision, 2);

    guest.incrementCounter();
    host.incrementCounter();
    await until(() => guest.snapshot.counter === 2);
    assert.equal(host.snapshot.counter, 2);
    assert.equal(guest.snapshot.revision, host.snapshot.revision);
  } finally {
    guest.leave();
    host.leave();
  }
});

test("Room Token が違うと参加できない", async () => {
  const factory = makeNetwork();
  const host = makeSession(factory);
  const guest = makeSession(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, "WRONGTOKENWRONGTOKEN");
    await until(() => guest.phase === "error");
    assert.match(guest.errorMessage, /Token/);
    assert.equal(host.phase, "host-waiting");
  } finally {
    guest.leave();
    host.leave();
  }
});

test("3人目は room-full で拒否される", async () => {
  const factory = makeNetwork();
  const host = makeSession(factory);
  const guest = makeSession(factory);
  const third = makeSession(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");

    await third.joinRoom(host.roomId, host.token);
    await until(() => third.phase === "error");
    assert.match(third.errorMessage, /3人目/);
    // 本来のゲストは影響を受けない
    assert.equal(guest.phase, "guest-connected");
  } finally {
    third.leave();
    guest.leave();
    host.leave();
  }
});

test("切断後に自動再接続し、状態が復旧する", async () => {
  const factory = makeNetwork();
  const host = makeSession(factory);
  const guest = makeSession(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");

    guest.incrementCounter();
    await until(() => host.snapshot.counter === 1);

    // ネットワーク切断を再現
    guest.conn.close();
    await until(() => guest.phase === "guest-reconnecting" || guest.phase === "guest-connected");
    await until(() => guest.phase === "guest-connected", 6000);
    await until(() => host.phase === "host-connected");
    assert.equal(guest.snapshot.counter, 1);

    guest.sendChat("戻りました");
    await until(() => host.snapshot.entries.some((e) => e.text === "戻りました"));
  } finally {
    guest.leave();
    host.leave();
  }
});

test("newGame（リマッチ）で両者の Game ID が更新される", async () => {
  const factory = makeNetwork();
  const host = makeSession(factory);
  const guest = makeSession(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    const before = guest.snapshot.gameId;

    host.newGame();
    await until(() => guest.snapshot.gameId !== before);
    assert.equal(guest.snapshot.gameId, host.snapshot.gameId);
    assert.equal(guest.snapshot.counter, 0);
    // Room ID は変わらない
    assert.equal(guest.roomId, host.roomId);
  } finally {
    guest.leave();
    host.leave();
  }
});
