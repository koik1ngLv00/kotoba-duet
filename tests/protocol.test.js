import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MessageDeduper,
  MessageType,
  createEnvelope,
  isAppVersionCompatible,
  validateEnvelope,
} from "../js/protocol.js";
import { APP_VERSION } from "../js/config.js";

test("封筒を作成して検証を通る", () => {
  const env = createEnvelope({
    type: MessageType.Hello,
    seq: 1,
    roomId: "ABCD2345",
    payload: { token: "X", clientId: "c-1" },
  });
  assert.equal(validateEnvelope(env, "ABCD2345"), null);
  assert.equal(env.appVersion, APP_VERSION);
  assert.ok(env.msgId.length > 0);
});

test("部屋が違う封筒は弾く", () => {
  const env = createEnvelope({ type: MessageType.Ping, seq: 1, roomId: "AAAA2222" });
  assert.equal(validateEnvelope(env, "BBBB3333"), "room-mismatch");
});

test("未知の種別・壊れた封筒は弾く", () => {
  assert.equal(validateEnvelope(null), "not-an-object");
  assert.equal(validateEnvelope({ v: 999 }), "protocol-version-mismatch");
  const env = createEnvelope({ type: MessageType.Ping, seq: 1, roomId: "AAAA2222" });
  env.type = "evil";
  assert.equal(validateEnvelope(env, "AAAA2222"), "unknown-type");
});

test("重複排除: 同じ msgId は2回目から弾く", () => {
  const deduper = new MessageDeduper(3);
  assert.equal(deduper.accept("a"), true);
  assert.equal(deduper.accept("a"), false);
  assert.equal(deduper.accept("b"), true);
  // 容量を超えると古いものから忘れる
  deduper.accept("c");
  deduper.accept("d");
  assert.equal(deduper.accept("a"), true);
});

test("アプリバージョン互換性: メジャー.マイナーまで一致で互換（厳密化）", () => {
  const [major, minor] = APP_VERSION.split(".");
  assert.equal(isAppVersionCompatible(`${major}.${minor}.99`), true);
  assert.equal(isAppVersionCompatible(`${major}.${Number(minor) + 1}.0`), false);
  assert.equal(isAppVersionCompatible(`${Number(major) + 1}.${minor}.0`), false);
  assert.equal(isAppVersionCompatible("999.0.0"), false);
  assert.equal(isAppVersionCompatible(undefined), false);
  assert.equal(isAppVersionCompatible("not-a-version"), false);
});
