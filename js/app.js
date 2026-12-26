// UI 層: DOM の描画と入力だけを担う。通信・状態管理は session.js へ委譲する。

import { APP_VERSION, PROTOCOL_VERSION } from "./config.js";
import { Session } from "./session.js";

const $ = (id) => document.getElementById(id);

const PHASE_LABELS = {
  idle: ["待機中", ""],
  "host-registering": ["部屋を登録中", "warn"],
  "host-waiting": ["相手の参加待ち", "warn"],
  "host-connected": ["接続中", "ok"],
  "guest-connecting": ["接続中…", "warn"],
  "guest-connected": ["接続中", "ok"],
  "guest-reconnecting": ["再接続中…", "warn"],
  error: ["エラー", "error"],
  closed: ["退出済み", ""],
};

const session = new Session({
  onUpdate: render,
  onLog: addEventLog,
});

function addEventLog(text, kind) {
  const line = document.createElement("div");
  if (kind === "error") line.className = "error";
  const time = new Date().toLocaleTimeString("ja-JP", { hour12: false });
  line.textContent = `[${time}] ${text}`;
  const log = $("eventLog");
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function render(view) {
  const inRoom = !!view.role && view.phase !== "idle" && view.phase !== "closed";
  $("lobbyPanel").classList.toggle("hidden", inRoom);
  $("roomPanel").classList.toggle("hidden", !inRoom);
  if (!inRoom) return;

  const [label, badgeClass] = PHASE_LABELS[view.phase] || [view.phase, ""];
  const badge = $("statusBadge");
  badge.textContent = label;
  badge.className = "badge " + badgeClass;

  let statusText = "";
  if (view.phase === "host-waiting") {
    statusText = view.guestReserved
      ? "ゲストの再接続を待っています"
      : "招待リンクを相手に送ってください";
  } else if (view.phase === "guest-reconnecting") {
    statusText = `再接続を試みています（${view.reconnectAttempt}回目）`;
  } else if (view.phase === "error") {
    statusText = view.errorMessage || "";
  } else if (view.phase === "host-connected" || view.phase === "guest-connected") {
    statusText = "相手とつながっています";
  }
  $("statusText").textContent = statusText;

  $("metaRole").textContent = view.role === "host" ? "ホスト" : "ゲスト";
  $("metaRoom").textContent = view.roomId || "-";
  $("metaGame").textContent = view.snapshot?.gameId || "-";
  $("metaSeed").textContent = view.snapshot?.seedFingerprint || "-";
  $("metaRevision").textContent = view.snapshot ? String(view.snapshot.revision) : "-";
  $("metaRtt").textContent = view.rttMs != null ? view.rttMs + " ms" : "-";
  $("metaAuth").textContent =
    { none: "未認証", "pending-confirmation": "受領確認中", confirmed: "確定" }[
      view.authState
    ] || "-";
  $("counterValue").textContent = view.snapshot ? String(view.snapshot.counter) : "0";

  // 招待リンクはホストだけに表示する
  const showInvite = view.role === "host" && view.token;
  $("inviteArea").classList.toggle("hidden", !showInvite);
  if (showInvite) {
    const url = new URL(location.href);
    url.hash = `room=${view.roomId}&token=${view.token}`;
    $("inviteLink").value = url.toString();
  }

  $("newGameBtn").classList.toggle("hidden", view.role !== "host");
  $("resetGuestBtn").classList.toggle("hidden", view.role !== "host");

  const canSend =
    view.role === "host" || view.phase === "guest-connected";
  $("chatInput").disabled = !canSend;
  $("incrementBtn").disabled = !canSend;

  renderChat(view);
}

function renderChat(view) {
  const log = $("chatLog");
  log.replaceChildren();
  const entries = view.snapshot?.entries || [];
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.textContent = "（まだメッセージはありません）";
    log.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const line = document.createElement("div");
    const mine =
      (view.role === "host" && entry.from === "host") ||
      (view.role === "guest" && entry.from === "guest");
    line.className = mine ? "mine" : "theirs";
    const who = entry.from === "host" ? "ホスト" : "ゲスト";
    line.textContent = `${who}: ${entry.text}`;
    log.appendChild(line);
  }
  log.scrollTop = log.scrollHeight;
}

// ---------- 入力イベント ----------

$("createBtn").addEventListener("click", async () => {
  try {
    await session.createRoom();
  } catch {
    /* エラーはログと状態表示に出る */
  }
});

$("resumeBtn").addEventListener("click", async () => {
  try {
    await session.createRoom({ resume: true });
  } catch {
    /* 同上 */
  }
});

$("joinForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await session.joinRoom($("roomInput").value, $("tokenInput").value);
  } catch (err) {
    addEventLog(err.message, "error");
  }
});

$("rejoinBtn").addEventListener("click", async () => {
  const saved = session.savedGuestSession();
  if (!saved) return;
  try {
    await session.joinRoom(saved.roomId, saved.token);
  } catch (err) {
    addEventLog(err.message, "error");
  }
});

$("copyBtn").addEventListener("click", async () => {
  const link = $("inviteLink").value;
  try {
    await navigator.clipboard.writeText(link);
    addEventLog("招待リンクをコピーしました");
  } catch {
    $("inviteLink").select();
    addEventLog("コピーできませんでした。リンクを選択したので手動でコピーしてください", "error");
  }
});

$("chatForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("chatInput").value.trim();
  if (!text) return;
  session.sendChat(text);
  $("chatInput").value = "";
});

$("incrementBtn").addEventListener("click", () => session.incrementCounter());
$("newGameBtn").addEventListener("click", () => session.newGame());
$("resetGuestBtn").addEventListener("click", () => session.resetGuestSlot());
$("leaveBtn").addEventListener("click", () => {
  session.leave();
  location.hash = "";
  initLobby();
});

// ---------- 初期化 ----------

function initLobby() {
  $("resumeBtn").classList.toggle("hidden", !session.hasSavedHostSession());
  $("rejoinBtn").classList.toggle("hidden", !session.savedGuestSession());

  // 招待リンク (#room=...&token=...) からの自動入力
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const room = params.get("room");
  const token = params.get("token");
  if (room) $("roomInput").value = room;
  if (token) $("tokenInput").value = token;
  if (room && token) {
    addEventLog("招待リンクを読み込みました。「参加する」を押してください");
  }
}

$("versionLine").textContent =
  `アプリバージョン ${APP_VERSION} / プロトコル v${PROTOCOL_VERSION}`;
initLobby();
addEventLog("Phase 0 通信プロトタイプを読み込みました");
