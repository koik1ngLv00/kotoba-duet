import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fingerprint,
  newGameId,
  newGameSeed,
  newRoomId,
  newRoomToken,
  normalizeRoomId,
  normalizeToken,
} from "../js/ids.js";

test("Room ID は8文字、紛らわしい文字を含まない", () => {
  for (let i = 0; i < 100; i++) {
    const id = newRoomId();
    assert.match(id, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  }
});

test("Room Token は Room ID より長く、別物として生成される", () => {
  assert.equal(newRoomToken().length, 20);
  assert.notEqual(newRoomId(), newRoomToken());
});

test("Game ID / Game Seed の形式", () => {
  assert.match(newGameId(), /^g-[a-z0-9]{10}$/);
  assert.equal(newGameSeed().length, 24);
  assert.notEqual(newGameSeed(), newGameSeed());
});

test("正規化: 小文字・空白・記号を吸収する", () => {
  assert.equal(normalizeRoomId(" abcd-2345 "), "ABCD2345");
  assert.equal(normalizeToken("abc def"), "ABCDEF");
  assert.equal(normalizeRoomId(null), "");
});

test("フィンガープリントは決定的で、入力が違えば変わる", () => {
  assert.equal(fingerprint("seed-a"), fingerprint("seed-a"));
  assert.notEqual(fingerprint("seed-a"), fingerprint("seed-b"));
});
