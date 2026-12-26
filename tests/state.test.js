import { test } from "node:test";
import assert from "node:assert/strict";

import { HostState } from "../js/state.js";

test("チャット意図で revision が増え、ログに残る", () => {
  const state = new HostState();
  const snap1 = state.applyIntent("guest", { kind: "chat", text: "こんにちは" });
  assert.equal(snap1.revision, 1);
  assert.equal(snap1.entries.length, 1);
  assert.equal(snap1.entries[0].from, "guest");

  const snap2 = state.applyIntent("host", { kind: "chat", text: "やあ" });
  assert.equal(snap2.revision, 2);
  assert.equal(snap2.entries.length, 2);
});

test("空チャット・未知の意図は適用しない", () => {
  const state = new HostState();
  assert.equal(state.applyIntent("guest", { kind: "chat", text: "   " }), null);
  assert.equal(state.applyIntent("guest", { kind: "hack" }), null);
  assert.equal(state.applyIntent("guest", null), null);
  assert.equal(state.revision, 0);
});

test("カウンター意図", () => {
  const state = new HostState();
  state.applyIntent("host", { kind: "increment" });
  const snap = state.applyIntent("guest", { kind: "increment" });
  assert.equal(snap.counter, 2);
  assert.equal(snap.revision, 2);
});

test("スナップショットに Game Seed 本体を含めない", () => {
  const state = new HostState();
  const snap = state.snapshot();
  assert.ok(snap.gameId);
  assert.ok(snap.seedFingerprint);
  assert.equal(JSON.stringify(snap).includes(state.gameSeed), false);
});

test("newGame で Game ID / Seed が変わり、状態が初期化される", () => {
  const state = new HostState();
  const before = state.snapshot();
  state.applyIntent("host", { kind: "increment" });
  const after = state.newGame();
  assert.notEqual(after.gameId, before.gameId);
  assert.notEqual(after.seedFingerprint, before.seedFingerprint);
  assert.equal(after.counter, 0);
  assert.equal(after.entries.length, 0);
  // revision は巻き戻らない（古いスナップショット判定のため）
  assert.ok(after.revision > before.revision);
});

test("ホスト用シリアライズで復旧できる", () => {
  const state = new HostState();
  state.applyIntent("guest", { kind: "chat", text: "復旧テスト" });
  const restored = HostState.restoreForHost(state.serializeForHost());
  assert.equal(restored.revision, state.revision);
  assert.equal(restored.gameId, state.gameId);
  assert.equal(restored.gameSeed, state.gameSeed);
  assert.equal(restored.entries[0].text, "復旧テスト");
});
