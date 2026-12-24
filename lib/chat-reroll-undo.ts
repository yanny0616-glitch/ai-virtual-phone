// 重 Roll 撤销副作用：被换掉的那一轮（或几轮）除了气泡，还可能改了变量、拉黑了人、切到线下、
// 发了朋友圈 / 评论、写了记忆、约了「稍后联系」。只按时间窗 + 归属认领，不认领的一律不动。
//
// 分两段：
// - 状态类（变量、拉黑、线下）重试一开始就退回，新一轮看到的是那一轮之前的样子；
//   新回复没出来（失败、沉默、中断）就原样放回。
// - 新建出来的东西（朋友圈、评论、记忆、稍后联系）重试一开始先记名单，新回复落盘后再删。
// 表情回应 / 撤回由聊天页按 responseBatchId 还原，好感由插件收到 reason="reroll" 的删除事件自己退账。
// 收 / 拒红包、代付、改日程、便签墙、外部工具这些不撤（要么不可逆，要么牵扯钱）。

import { clearCharBlock, restoreCharBlock } from "./chat-block";
import { CHAT_OFFLINE_MODE_PREFIX, type ChatMessage, type ChatSession } from "./chat-storage";
import { revertAiVarChanges } from "./chat-variables";
import { kvGet } from "./kv-db";
import { deleteMemoryEntries, loadMemoryEntries } from "./memory-storage";
import { deleteMomentComment, deleteMomentPost, loadAllMomentComments, loadMomentPosts, loadPendingReactions, removePendingReaction } from "./moments-storage";
import { switchChatMode } from "./reply-style";
import { CHAT_PLUGIN_WAKE_PREFIX, loadTimedWakeSchedules, removeTimedWakeSchedule } from "./timed-wake-storage";

export type RerollWindow = { since: number; until: number };

// 一轮里的副作用有的在气泡落盘前（工具、动作标签，生成中就执行），有的紧跟其后（变量、拉黑）
const BEFORE_FIRST_BUBBLE_MS = 5 * 60 * 1000;
const AFTER_LAST_BUBBLE_MS = 60 * 1000;

const timeOf = (m?: Pick<ChatMessage, "createdAt">) => (m ? Date.parse(m.createdAt) || 0 : 0);

/** 被换掉那几轮的时间窗：不早于留下来的最后一条，不晚于现在（新一轮的东西都在现在之后） */
export function rerollWindow(kept: ChatMessage[], removed: ChatMessage[], now = Date.now()): RerollWindow | null {
    if (!removed.length) return null;
    const first = timeOf(removed[0]);
    const last = Math.max(...removed.map(timeOf));
    if (!first || !last) return null;
    const since = Math.max(timeOf(kept.at(-1)), first - BEFORE_FIRST_BUBBLE_MS);
    const until = Math.min(now, last + AFTER_LAST_BUBBLE_MS);
    return until >= since ? { since, until } : null;
}

const inWindow = (win: RerollWindow, at: number | string | undefined) => {
    const t = typeof at === "number" ? at : Date.parse(at || "");
    return Number.isFinite(t) && t >= win.since && t <= win.until;
};

const isOffline = (sessionId: string) => kvGet(CHAT_OFFLINE_MODE_PREFIX + sessionId) === "1";

/** 状态类退回；返回「放回去」的函数 */
export function undoRoundState(session: ChatSession, removed: ChatMessage[], win: RerollWindow): () => void {
    const restores: Array<() => void> = [];
    restores.push(revertAiVarChanges(session.id, session.isGroup ? undefined : session.contactId, win.since, win.until));
    if (!session.isGroup) {
        const block = session.charBlock;
        if (block && inWindow(win, block.at)) {
            clearCharBlock(session.id);
            restores.push(() => restoreCharBlock(session.id, block));
        }
        // 角色切线上 / 线下会留一条 modeSwitch 系统消息，跟着旧回复一起删；这里把模式也切回去
        const switches = removed.filter(m => m.role === "system" && (m.mediaData?.modeSwitch === "offline" || m.mediaData?.modeSwitch === "online"));
        if (switches.length) {
            const latest = switches[switches.length - 1].mediaData?.modeSwitch === "offline";
            const before = !(switches[0].mediaData?.modeSwitch === "offline");
            if (isOffline(session.id) === latest && latest !== before) {
                switchChatMode(session, before ? "offline" : "online", "user");
                restores.push(() => { if (isOffline(session.id) === before) switchChatMode(session, latest ? "offline" : "online", "user"); });
            }
        }
    }
    return () => { for (const restore of restores.reverse()) restore(); };
}

export type RoundCreations = { postIds: string[]; commentIds: string[]; memoryIds: string[]; wakeIds: string[] };

/** 重试开始时记下那一轮新建的东西（这时新一轮还没跑，窗口里的都是旧的） */
export async function collectRoundCreations(session: ChatSession, win: RerollWindow): Promise<RoundCreations> {
    const empty: RoundCreations = { postIds: [], commentIds: [], memoryIds: [], wakeIds: [] };
    if (session.isGroup || !session.contactId) return empty;
    const cid = session.contactId;
    const postIds = loadMomentPosts().filter(p => p.authorType === "character" && p.authorId === cid && inWindow(win, p.createdAt)).map(p => p.id);
    const postSet = new Set(postIds);
    const commentIds = loadAllMomentComments()
        .filter(c => c.authorType === "character" && c.authorId === cid && !postSet.has(c.postId) && inWindow(win, c.createdAt))
        .map(c => c.id);
    const memoryIds = (await loadMemoryEntries(cid).catch(() => []))
        .filter(e => e.metadata?.origin === "ai_tool" && e.metadata?.sessionId === session.id && !e.metadata?.approvedByUser && inWindow(win, e.createdAt))
        .map(e => e.id);
    const wakeIds = loadTimedWakeSchedules()
        .filter(w => w.sessionId === session.id && !w.id.startsWith(CHAT_PLUGIN_WAKE_PREFIX) && w.source !== "user" && inWindow(win, w.createdAt))
        .map(w => w.id);
    return { postIds, commentIds, memoryIds, wakeIds };
}

/** 新回复落盘后删掉名单里的东西，返回删了几样 */
export async function deleteRoundCreations(c: RoundCreations): Promise<number> {
    const postSet = new Set(c.postIds);
    for (const id of c.postIds) deleteMomentPost(id);
    for (const task of loadPendingReactions()) if (postSet.has(task.postId)) removePendingReaction(task.id);
    for (const id of c.commentIds) deleteMomentComment(id);
    if (c.memoryIds.length) await deleteMemoryEntries(c.memoryIds).catch(() => undefined);
    if (c.wakeIds.length) {
        for (const id of c.wakeIds) removeTimedWakeSchedule(id);
        // 服务端兜底推送也一起取消（动态引入避免模块环）
        void import("./push-bailout-client").then(m => { for (const id of c.wakeIds) m.cancelBailoutKey(`timedwake:${id}`); }).catch(() => undefined);
    }
    return c.postIds.length + c.commentIds.length + c.memoryIds.length + c.wakeIds.length;
}
