// ID 生成。Room ID / Room Token / Game Seed / Game ID / Client ID は
// すべて別物として生成し、用途を混ぜない。

// 紛らわしい文字 (0/O, 1/I/L) を除いた英数字
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomString(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

// 公開してよい部屋の識別子。PeerJS の Peer ID の一部になる。
export function newRoomId() {
  return randomString(8);
}

// 部屋への参加を許可する秘密。招待リンクのフラグメント (#...) に載せる。
// フラグメントはサーバーへ送信されない。
export function newRoomToken() {
  return randomString(20);
}

// 1ゲーム（リマッチのたびに変わる）の識別子。
export function newGameId() {
  return "g-" + randomString(10).toLowerCase();
}

// 盤面生成用シード。Phase 0 では生成して保持するだけで、相手には
// フィンガープリントのみを共有する（将来、公開盤面同期方式と
// シード方式のどちらを採るか決めるまで、シード自体は送らない）。
export function newGameSeed() {
  return randomString(24);
}

// 初回認証時にホストがゲストへ発行する再接続専用トークン。
// Client ID（識別子）とは別に、これが再接続の資格情報になる。
export function newReconnectToken() {
  return randomString(24);
}

// 端末（ブラウザ）ごとの識別子。再接続時に「同じゲスト」だと
// ホストが判定するために使う。
export function newClientId() {
  return "c-" + randomString(12).toLowerCase();
}

export function newMessageId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "m-" + randomString(16).toLowerCase();
}

// シードの表示用フィンガープリント（暗号用途ではない）。
export function fingerprint(text) {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0");
}

export function normalizeRoomId(value) {
  return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function normalizeToken(value) {
  return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}
