// Phase 0.1: ChatGPT 独立レビュー指摘事項への回帰テスト
import { test } from "node:test";
import assert from "node:assert/strict";

import { Session } from "../js/session.js";
import { MessageType, createEnvelope, validateEnvelope } from "../js/protocol.js";

// ---- 偽ネットワーク（遅延・無応答ホストも再現できる） ----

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

function makeNetwork({ joinDelayMs = 0, hostDelayMs = 0, silentHost = false } = {}) {
  const hosts = new Map();
  let counter = 0;
  return (handlers) => ({
    async host(roomId, timeoutMs) {
      if (hostDelayMs > 0) {
        if (timeoutMs && hostDelayMs > timeoutMs) {
          await new Promise((r) => setTimeout(r, timeoutMs));
          throw Object.assign(new Error("timeout"), { type: "timeout" });
        }
        await new Promise((r) => setTimeout(r, hostDelayMs));
      }
      if (hosts.has(roomId)) {
        throw Object.assign(new Error("taken"), { type: "unavailable-id" });
      }
      hosts.set(roomId, handlers);
      this.roomId = roomId;
    },
    async join(roomId) {
      if (joinDelayMs > 0) await new Promise((r) => setTimeout(r, joinDelayMs));
      const hostHandlers = hosts.get(roomId);
      if (!hostHandlers) {
        throw Object.assign(new Error("no room"), { type: "peer-unavailable" });
      }
      counter += 1;
      const guestSide = new FakeConnection("host");
      const hostSide = new FakeConnection("guest-" + counter);
      guestSide.other = hostSide;
      hostSide.other = guestSide;
      if (!silentHost) {
        queueMicrotask(() => hostHandlers.onGuestConnection(hostSide));
      }
      return guestSide;
    },
    close() {
      if (this.roomId) hosts.delete(this.roomId);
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
  const storage = options.storage || { local: makeStorage(), session: makeStorage() };
  const session = new Session({
    transportFactory: factory,
    storage,
    timeouts: options.timeouts || {},
  });
  return { session, storage };
}

async function until(predicate, timeoutMs = 6000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("until: timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 修正1: 古い Game ID の操作を拒否 ----

test("修正1: リマッチ前の Game ID の Intent は新しいゲームに適用されない", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    const oldGameId = guest.snapshot.gameId;

    host.newGame();
    await until(() => guest.snapshot.gameId !== oldGameId);

    // リマッチ前に送られた想定の古い Intent を直接流し込む
    const stale = createEnvelope({
      type: MessageType.Intent,
      seq: 999,
      roomId: host.roomId,
      gameId: oldGameId,
      payload: { kind: "increment" },
    });
    guest.conn.send(stale);
    await sleep(100);
    assert.equal(host.snapshot.counter, 0);
    assert.equal(guest.snapshot.counter, 0);

    // 現在の Game ID の操作は通常どおり通る
    guest.incrementCounter();
    await until(() => host.snapshot.counter === 1);
  } finally {
    guest.leave();
    host.leave();
  }
});

// ---- 修正2: Welcome 待機 / ホスト登録タイムアウト ----

test("修正2: Welcome が来なければタイムアウトして再接続へ移る", async () => {
  const factory = makeNetwork({ silentHost: true });
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory, { timeouts: { welcomeMs: 120 } }).session;
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.reconnectAttempt >= 1);
    assert.notEqual(guest.phase, "guest-connected");
  } finally {
    guest.leave();
    host.leave();
  }
});

test("修正2: ホスト登録がタイムアウトしたらエラーになる", async () => {
  const factory = makeNetwork({ hostDelayMs: 500 });
  const host = makePlayer(factory, { timeouts: { hostRegisterMs: 100 } }).session;
  await assert.rejects(() => host.createRoom());
  assert.equal(host.phase, "error");
  host.leave();
});

// ---- 修正3: 退出後にロビーへ戻れる ----

test("修正3: 退出後は役割・部屋状態が初期化されロビー表示に戻る", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  await host.createRoom();
  await guest.joinRoom(host.roomId, host.token);
  await until(() => guest.phase === "guest-connected");

  guest.leave();
  const guestView = guest.view();
  assert.equal(guestView.role, null);
  assert.equal(guestView.roomId, null);
  assert.equal(guestView.phase, "closed");

  host.leave();
  const hostView = host.view();
  assert.equal(hostView.role, null);
  assert.equal(hostView.roomId, null);
  assert.equal(hostView.phase, "closed");
});

// ---- 修正4: payload の厳密検証 ----

test("修正4: snapshot が欠落したメッセージは検証で弾く", () => {
  const env = createEnvelope({
    type: MessageType.Snapshot,
    seq: 1,
    roomId: "ABCD2345",
    gameId: "g-abc",
    revision: 1,
    payload: {},
  });
  assert.match(validateEnvelope(env, "ABCD2345"), /invalid-payload/);
});

test("修正4: 種別ごとに不正な payload を弾く", () => {
  const base = { seq: 1, roomId: "ABCD2345" };
  const cases = [
    createEnvelope({ ...base, type: MessageType.Hello, payload: { clientId: "c-1" } }),
    createEnvelope({ ...base, type: MessageType.Ping, payload: { t0: "now" } }),
    createEnvelope({ ...base, type: MessageType.Intent, payload: { kind: "hack" } }),
    createEnvelope({ ...base, type: MessageType.Intent, payload: { kind: "chat", text: 42 } }),
    createEnvelope({ ...base, type: MessageType.Reject, payload: { reason: "whatever" } }),
    createEnvelope({
      ...base,
      type: MessageType.Welcome,
      gameId: "g-abc",
      revision: 0,
      payload: {
        snapshot: {
          revision: 0,
          counter: 0,
          entries: [],
          gameId: "g-abc",
          seedFingerprint: "0123abcd",
        },
        // reconnectToken 欠落
      },
    }),
  ];
  for (const env of cases) {
    assert.match(validateEnvelope(env, "ABCD2345"), /invalid-payload/, env.type);
  }
});

test("修正4: 封筒とスナップショットの gameId 不一致を弾く", () => {
  const env = createEnvelope({
    type: MessageType.Snapshot,
    seq: 1,
    roomId: "ABCD2345",
    gameId: "g-other",
    revision: 0,
    payload: {
      snapshot: {
        revision: 0,
        counter: 0,
        entries: [],
        gameId: "g-abc",
        seedFingerprint: "0123abcd",
      },
    },
  });
  assert.equal(validateEnvelope(env, "ABCD2345"), "game-id-mismatch");
});

// ---- 修正5: 現在有効な接続以外からの操作を拒否 ----

test("修正5: 置き換えられた旧接続からの Intent は適用されない", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    const oldHostSide = guest.conn.other;

    guest.conn.close();
    await until(() => guest.phase === "guest-connected", 8000);
    await until(() => host.phase === "host-connected");

    const env = createEnvelope({
      type: MessageType.Intent,
      seq: 999,
      roomId: host.roomId,
      gameId: host.snapshot.gameId,
      payload: { kind: "increment" },
    });
    oldHostSide.onMessage(env);
    await sleep(100);
    assert.equal(host.snapshot.counter, 0);
  } finally {
    guest.leave();
    host.leave();
  }
});

// ---- 修正6: 非同期競合 ----

test("修正6: 接続試行中に退出しても、後から接続が確立しない", async () => {
  const factory = makeNetwork({ joinDelayMs: 250 });
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  try {
    await host.createRoom();
    const joining = guest.joinRoom(host.roomId, host.token);
    await sleep(50);
    guest.leave();
    await joining;
    await sleep(100);
    assert.equal(guest.phase, "closed");
    assert.equal(guest.view().role, null);
    assert.equal(host.phase, "host-waiting");
  } finally {
    host.leave();
  }
});

test("修正6: 部屋登録中に退出しても、後から部屋が残らない", async () => {
  const factory = makeNetwork({ hostDelayMs: 250 });
  const host = makePlayer(factory).session;
  const creating = host.createRoom();
  await sleep(50);
  host.leave();
  await creating;
  await sleep(50);
  assert.equal(host.phase, "closed");
  assert.equal(host.view().role, null);
});

// ---- 修正7: 再接続トークン ----

test("修正7: Client ID を真似ても再接続トークンなしでは再接続できない", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  const impostor = makePlayer(factory).session;
  try {
    await host.createRoom();
    await guest.joinRoom(host.roomId, host.token);
    await until(() => guest.phase === "guest-connected");
    assert.ok(guest.reconnectToken);

    impostor.clientId = guest.clientId; // Client ID のなりすまし
    await impostor.joinRoom(host.roomId, host.token);
    await until(() => impostor.phase === "error");
    assert.match(impostor.errorMessage, /再接続/);
    assert.equal(guest.phase, "guest-connected");
  } finally {
    impostor.leave();
    guest.leave();
    host.leave();
  }
});

// ---- 修正8: ゲスト枠リセットで Room Token 更新 ----

test("修正8: ゲスト枠リセットで古い招待リンクが無効になる", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guest = makePlayer(factory).session;
  const nextGuest = makePlayer(factory).session;
  try {
    await host.createRoom();
    const oldToken = host.token;
    await guest.joinRoom(host.roomId, oldToken);
    await until(() => guest.phase === "guest-connected");

    host.resetGuestSlot();
    assert.notEqual(host.token, oldToken);

    await nextGuest.joinRoom(host.roomId, oldToken);
    await until(() => nextGuest.phase === "error");
    assert.match(nextGuest.errorMessage, /Token/);

    const retry = makePlayer(factory).session;
    try {
      await retry.joinRoom(host.roomId, host.token);
      await until(() => retry.phase === "guest-connected");
    } finally {
      retry.leave();
    }
  } finally {
    nextGuest.leave();
    guest.leave();
    host.leave();
  }
});

// ---- 修正10: 保存領域の独立とホスト再読み込み復旧 ----

test("修正10: ホスト再読み込み後、同じ保存領域から部屋と状態が復旧しゲストが再接続する", async () => {
  const factory = makeNetwork();
  const hostPlayer = makePlayer(factory);
  const guest = makePlayer(factory).session;
  let host2 = null;
  try {
    await hostPlayer.session.createRoom();
    const roomId = hostPlayer.session.roomId;
    const token = hostPlayer.session.token;
    await guest.joinRoom(roomId, token);
    await until(() => guest.phase === "guest-connected");
    guest.incrementCounter();
    guest.sendChat("復旧テスト");
    await until(() => hostPlayer.session.snapshot.counter === 1);

    // ホストのページ再読み込みを再現（保存領域は残る）
    hostPlayer.session.dispose();
    host2 = makePlayer(factory, { storage: hostPlayer.storage }).session;
    assert.equal(host2.hasSavedHostSession(), true);
    await host2.createRoom({ resume: true });
    assert.equal(host2.roomId, roomId);
    assert.equal(host2.snapshot.counter, 1);
    assert.equal(host2.snapshot.entries.length, 1);

    // ゲストは再接続トークンで自動再接続し、状態を受け取る
    await until(() => guest.phase === "guest-connected", 10000);
    await until(() => host2.phase === "host-connected");
    assert.equal(guest.snapshot.counter, 1);

    guest.sendChat("戻りました");
    await until(() => host2.snapshot.entries.some((e) => e.text === "戻りました"));
  } finally {
    guest.leave();
    host2?.leave();
  }
});

test("修正10: ゲスト再読み込み後、保存済み資格情報で再参加できる", async () => {
  const factory = makeNetwork();
  const host = makePlayer(factory).session;
  const guestPlayer = makePlayer(factory);
  let guest2 = null;
  try {
    await host.createRoom();
    await guestPlayer.session.joinRoom(host.roomId, host.token);
    await until(() => guestPlayer.session.phase === "guest-connected");

    guestPlayer.session.dispose();
    await until(() => host.phase === "host-waiting");

    guest2 = makePlayer(factory, { storage: guestPlayer.storage }).session;
    const saved = guest2.savedGuestSession();
    assert.ok(saved.reconnectToken);
    await guest2.joinRoom(saved.roomId, saved.token);
    await until(() => guest2.phase === "guest-connected");
    assert.equal(guest2.clientId, guestPlayer.session.clientId);
  } finally {
    guest2?.leave();
    host.leave();
  }
});
