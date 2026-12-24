// 线下输入框里还没进聊天记录的字，按会话存进 kv，刷新、退出再进、被系统回收都还在：
// - draft：没点发送的；
// - pending：点了发送、回复还没生成完的。线下要等回复成功才把这一轮写进记录，
//   这期间页面没了的话，用户写的长文就只剩这一份。

import { kvGet, kvRemove, kvSet } from "./kv-db";

export const CHAT_OFFLINE_INPUT_PREFIX = "chat-offline-input:";
/** 一次线下生成结束（成功、失败、停止都算）；离开过聊天页、重新挂载的聊天室靠它收尾 */
export const CHAT_OFFLINE_RUN_FINISHED_EVENT = "chat-offline-run-finished";

export type OfflineInput = { draft: string; pending: string };

export function loadOfflineInput(sessionId: string): OfflineInput {
    try {
        const parsed = JSON.parse(kvGet(CHAT_OFFLINE_INPUT_PREFIX + sessionId) || "{}") as Partial<OfflineInput> | null;
        return {
            draft: typeof parsed?.draft === "string" ? parsed.draft : "",
            pending: typeof parsed?.pending === "string" ? parsed.pending : "",
        };
    } catch {
        return { draft: "", pending: "" };
    }
}

function writeOfflineInput(sessionId: string, next: OfflineInput): void {
    if (!sessionId) return;
    const current = loadOfflineInput(sessionId);
    const draft = next.draft.trim() ? next.draft : "";
    if (current.draft === draft && current.pending === next.pending) return;
    if (draft || next.pending) kvSet(CHAT_OFFLINE_INPUT_PREFIX + sessionId, JSON.stringify({ draft, pending: next.pending }));
    else kvRemove(CHAT_OFFLINE_INPUT_PREFIX + sessionId);
}

export function saveOfflineDraft(sessionId: string, draft: string): void {
    writeOfflineInput(sessionId, { ...loadOfflineInput(sessionId), draft });
}

/** 点了发送：输入框清空，这段字转为「等回复」 */
export function markOfflinePending(sessionId: string, text: string): void {
    writeOfflineInput(sessionId, { draft: "", pending: text });
}

/** 这一轮已经写进记录，或者已经放回输入框 */
export function clearOfflinePending(sessionId: string): void {
    writeOfflineInput(sessionId, { ...loadOfflineInput(sessionId), pending: "" });
}

export function joinOfflineText(pending: string, draft: string): string {
    if (!pending) return draft;
    return draft.trim() ? `${pending}\n${draft}` : pending;
}

/** 没等到回复的字并回草稿，返回输入框该显示的内容 */
export function reclaimOfflinePending(sessionId: string): string {
    const { draft, pending } = loadOfflineInput(sessionId);
    const text = joinOfflineText(pending, draft);
    writeOfflineInput(sessionId, { draft: text, pending: "" });
    return text;
}
