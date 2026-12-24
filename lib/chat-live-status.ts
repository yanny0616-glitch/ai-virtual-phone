// 聊天列表要看的两种「进行中」状态：
// - 输入草稿：输入框里没发出去的字，按会话存进 kv，退出聊天、刷新页面都还在；
// - 正在生成：角色这一轮还在回（离开聊天页后生成也会继续跑），只放内存。
// 变化时广播 CHAT_LIVE_STATUS_EVENT，聊天列表据此重绘。

import { kvGet, kvRemove, kvSet } from "./kv-db";

export const CHAT_LIVE_STATUS_EVENT = "chat-live-status-changed";
export const CHAT_DRAFT_PREFIX = "chat-draft:";
const MAX_DRAFT_LENGTH = 4000;
// 和聊天页的生成锁同一个时长：超过就当成异常残留，不再显示「正在输入」
const GENERATING_TTL_MS = 5 * 60 * 1000;

const generating = new Map<string, number>();

function emit(sessionId: string): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(CHAT_LIVE_STATUS_EVENT, { detail: { sessionId } }));
}

export function loadChatDraft(sessionId: string): string {
    if (!sessionId) return "";
    return kvGet(CHAT_DRAFT_PREFIX + sessionId) || "";
}

/** 存草稿；空白内容等于清除。内容没变不写、不广播。 */
export function saveChatDraft(sessionId: string, text: string): void {
    if (!sessionId) return;
    const value = text.trim() ? text.slice(0, MAX_DRAFT_LENGTH) : "";
    if (value === loadChatDraft(sessionId)) return;
    if (value) kvSet(CHAT_DRAFT_PREFIX + sessionId, value);
    else kvRemove(CHAT_DRAFT_PREFIX + sessionId);
    emit(sessionId);
}

// 已读：角色这一轮开始生成的时刻。这之前用户发的消息都算 TA 看过了（哪怕最后选择不回）
export const CHAT_READ_AT_PREFIX = "chat-read-at:";

export function markSessionReadNow(sessionId: string, now = Date.now()): void {
    if (!sessionId) return;
    kvSet(CHAT_READ_AT_PREFIX + sessionId, String(now));
}

export function getSessionReadAt(sessionId: string): number {
    const raw = sessionId ? kvGet(CHAT_READ_AT_PREFIX + sessionId) : null;
    const value = raw ? Number(raw) : 0;
    return Number.isFinite(value) ? value : 0;
}

export function setSessionGenerating(sessionId: string, on: boolean): void {
    if (!sessionId) return;
    const had = generating.has(sessionId);
    if (on) generating.set(sessionId, Date.now());
    else generating.delete(sessionId);
    if (had !== on) emit(sessionId);
}

export function isSessionGenerating(sessionId: string, now = Date.now()): boolean {
    const startedAt = generating.get(sessionId);
    if (!startedAt) return false;
    if (now - startedAt > GENERATING_TTL_MS) {
        generating.delete(sessionId);
        return false;
    }
    return true;
}
