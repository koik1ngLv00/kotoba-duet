// ホスト権威型の状態管理。通信にも UI にも依存しない純粋モジュール。
// Phase 0 の状態は「共有カウンター」と「メッセージログ」だけだが、
// 将来のゲーム状態も同じ形（ホストが適用 → revision++ → スナップショット配信）
// で扱う。

import { MAX_CHAT_LENGTH, MAX_LOG_ENTRIES } from "./config.js";
import { fingerprint, newGameId, newGameSeed } from "./ids.js";

export class HostState {
  constructor() {
    this.revision = 0;
    this.counter = 0;
    this.entries = []; // {revision, from: "host"|"guest", text, at}
    this.gameId = newGameId();
    this.gameSeed = newGameSeed();
  }

  // リマッチ相当: Game ID と Game Seed を作り直し、状態を初期化する。
  // Room ID / Room Token は変わらない。
  newGame() {
    this.gameId = newGameId();
    this.gameSeed = newGameSeed();
    this.counter = 0;
    this.entries = [];
    this.revision += 1;
    return this.snapshot();
  }

  // 操作意図を検証して適用する。成功したら新しいスナップショット、
  // 失敗したら null を返す。
  applyIntent(from, intent) {
    if (!intent || typeof intent !== "object") return null;

    if (intent.kind === "chat") {
      const text = String(intent.text || "").trim().slice(0, MAX_CHAT_LENGTH);
      if (!text) return null;
      this.revision += 1;
      this.entries.push({ revision: this.revision, from, text, at: Date.now() });
      if (this.entries.length > MAX_LOG_ENTRIES) {
        this.entries = this.entries.slice(-MAX_LOG_ENTRIES);
      }
      return this.snapshot();
    }

    if (intent.kind === "increment") {
      this.revision += 1;
      this.counter += 1;
      return this.snapshot();
    }

    return null;
  }

  // ゲストへ送ってよい形。Game Seed 本体は含めず、
  // フィンガープリントだけを含める。
  snapshot() {
    return {
      revision: this.revision,
      counter: this.counter,
      entries: [...this.entries],
      gameId: this.gameId,
      seedFingerprint: fingerprint(this.gameSeed),
    };
  }

  // ホスト側のページ再読み込み復旧用（sessionStorage 保存）。
  // シード本体を含むので、外部へ送ってはいけない。
  serializeForHost() {
    return JSON.stringify({
      revision: this.revision,
      counter: this.counter,
      entries: this.entries,
      gameId: this.gameId,
      gameSeed: this.gameSeed,
    });
  }

  static restoreForHost(json) {
    const data = JSON.parse(json);
    const state = new HostState();
    state.revision = data.revision ?? 0;
    state.counter = data.counter ?? 0;
    state.entries = Array.isArray(data.entries) ? data.entries : [];
    state.gameId = data.gameId || state.gameId;
    state.gameSeed = data.gameSeed || state.gameSeed;
    return state;
  }
}
