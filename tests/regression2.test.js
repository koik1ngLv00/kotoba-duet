// Phase 0.1 追加修正（ChatGPT 再レビュー3項目）への回帰テスト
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
    // 指定種別の最初の1通だけ落とす（Welcome 喪失などの再現）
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

function makeNetwork({ dropFirstOfType = null, hostDelays = [] } = {}) {
  const network = { hosts: new Map(), dropFirstOfType, dropped: false, hostDelays: [...hostDelays] };
  let counter = 0;
  const factory = (handlers) => ({
    async host(roomId) {
      const delay = network.hostDelays.length ? network.hostDelays.shift() : 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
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

function makePlayer(factory, options = {}) {
  return new Session({
    transportFactory: factory,
    storage: { local: makeStorage(), session: makeStorage() },
    timeouts: options.timeouts || {},
  });
}

async function until(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("until: timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 追加修正1: 古い世代が現行 transport を閉じない ----

test("追加修正1: 部屋A登録中に退出して部屋Bを作っても、Bは閉じられない", async () => {
  const factory = makeNetwork({ hostDelays: [300, 0] });
  const host = makePlayer(factory);
  const guest = makePlayer(factory);
  try {
    const creatingA = host.createRoom();
    const roomA = host.roomId;
    await sleep(50);
    host.leave();
    await host.createRoom();
    const roomB = host.roomId;
    assert.notEqual(roomB, roomA);
    assert.equal(host.phase, "host-waiting");

    await creatingA; // 部屋Aの登録完了が後から届く
    await sleep(50);
    assert.equal(host.phase, "host-waiting");
    assert.equal(host.roomId, roomB);

    // 部屋Bが生きていて、ゲストが参加できる
    await guest.joinRoom(roomB, host.token);
    await until(() => guest.phase === "guest-connected");
    assert.equal(host.phase, "host-connected");
  } finally {
    guest.leave();
    host.leave();
  }
});

// ---- 追加修正2: Welcome 喪失からの復旧 ----

test("追加修正2: 初回Welcomeが届かなくても再参加で復旧し、仮認証が確認済みになる", async () => {
  const factory = makeNetwork({ dropFirstOfType: "welcome" });
  const host = makePlayer(factory);
  const guest = makePlayer(factory, { timeouts: { welcomeMs: 150 } });
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    // Welcome 喪失 → タイムアウト → 自動再接続 → 再発行で復旧
    await until(() => guest.phase === "guest-connected", 10000);
    await until(() => host.guestReconnectToken !== null);
    assert.equal(guest.reconnectToken, host.guestReconnectToken);
    assert.equal(host.pendingReconnectTokens.length, 0);

    guest.sendChat("復旧しました");
    await until(() => host.snapshot.entries.some((e) => e.text === "復旧しました"));
  } finally {
    guest.leave();
    host.leave();
  }
});

test("追加修正2: 受領確認が届かなくても、再接続時のトークン提示で確認済みになる", async () => {
  const factory = makeNetwork({ dropFirstOfType: "auth-confirm" });
  const host = makePlayer(factory);
  const guest = makePlayer(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    await sleep(50);
    // 受領確認が落ちたので、ホスト側は仮認証のまま
    assert.equal(host.guestReconnectToken, null);
    assert.equal(host.pendingReconnectTokens.length, 1);

    guest.conn.close();
    await until(() => guest.phase === "guest-connected", 10000);
    await until(() => host.guestReconnectToken !== null);
    assert.equal(guest.reconnectToken, host.guestReconnectToken);
    assert.equal(host.pendingReconnectTokens.length, 0);
  } finally {
    guest.leave();
    host.leave();
  }
});

test("追加修正2: 仮認証の期限を過ぎたら再発行されず拒否される", async () => {
  const factory = makeNetwork({ dropFirstOfType: "welcome" });
  const host = makePlayer(factory, { timeouts: { pendingAuthMs: 250 } });
  const guest = makePlayer(factory, { timeouts: { welcomeMs: 100 } });
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    // 再接続は約1秒後で、仮認証期限（250ms）を過ぎている
    await until(() => guest.phase === "error", 10000);
    assert.match(guest.errorMessage, /再接続/);
  } finally {
    guest.leave();
    host.leave();
  }
});

// ---- 追加修正3: ゲスト交代時の初期化 ----

test("追加修正3: ゲスト枠リセット後の新ゲストに前任者の履歴が共有されない", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory);
  const guest1 = makePlayer(factory);
  const guest2 = makePlayer(factory);
  try {
    await host.createRoom();
    await guest1.joinRoom(host.roomId, host.token);
    await until(() => guest1.phase === "guest-connected");
    guest1.sendChat("前任者の秘密の話");
    guest1.incrementCounter();
    await until(() => host.snapshot.counter === 1);
    const oldGameId = host.snapshot.gameId;

    host.resetGuestSlot();
    await guest2.joinRoom(host.roomId, host.token);
    await until(() => guest2.phase === "guest-connected");
    assert.equal(guest2.snapshot.entries.length, 0);
    assert.equal(guest2.snapshot.counter, 0);
    assert.notEqual(guest2.snapshot.gameId, oldGameId);
  } finally {
    guest2.leave();
    guest1.leave();
    host.leave();
  }
});

test("追加修正3: ゲスト退出後の新ゲストにも履歴が引き継がれない", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory);
  const guest1 = makePlayer(factory);
  const guest2 = makePlayer(factory);
  try {
    await host.createRoom();
    await guest1.joinRoom(host.roomId, host.token);
    await until(() => guest1.phase === "guest-connected");
    guest1.sendChat("前任者の話");
    await until(() => host.snapshot.entries.length === 1);

    guest1.leave();
    await until(() => host.phase === "host-waiting");

    await guest2.joinRoom(host.roomId, host.token);
    await until(() => guest2.phase === "guest-connected");
    assert.equal(guest2.snapshot.entries.length, 0);
  } finally {
    guest2.leave();
    host.leave();
  }
});

test("追加修正3: 同一ゲストの再接続では履歴が保持される", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory);
  const guest = makePlayer(factory);
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    guest.sendChat("保持される話");
    await until(() => host.snapshot.entries.length === 1);

    guest.conn.close();
    await until(() => guest.phase === "guest-connected", 10000);
    assert.equal(guest.snapshot.entries.length, 1);
    assert.equal(guest.snapshot.entries[0].text, "保持される話");
  } finally {
    guest.leave();
    host.leave();
  }
});
