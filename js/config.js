// アプリ全体の定数。バージョンはここだけを正とする。
export const APP_NAME = "ことばデュエット（仮）";
export const APP_VERSION = "0.1.3-phase0.1.2";
export const PROTOCOL_VERSION = 4;

// PeerJS Cloud 上で他アプリと衝突しないための名前空間。
// Room ID そのものは公開情報であり、秘密は Room Token 側に持つ。
export const PEER_ID_PREFIX = "kotoba-duet-v1-";

export const HEARTBEAT_INTERVAL_MS = 5000;
export const STALE_AFTER_MS = 15000;
export const HANDSHAKE_TIMEOUT_MS = 10000;
export const HOST_REGISTER_TIMEOUT_MS = 15000;
export const WELCOME_TIMEOUT_MS = 10000;
export const MAX_CHAT_LENGTH = 500;
export const MAX_LOG_ENTRIES = 100;

// 仮認証（再接続トークン受領確認前）の有効期限。
// 初回 Welcome が届かなかったゲストが、期限内に再参加して
// トークンの再発行を受けられる。
export const PENDING_AUTH_TTL_MS = 120000;

// ゲストが認証確定応答を受け取るまで、受領確認を再送する間隔。
export const AUTH_CONFIRM_RESEND_MS = 3000;
