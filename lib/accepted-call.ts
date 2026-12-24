// 接听来电的交接。桌面按下「接听」时，聊天 APP 可能还没挂好，也可能停在列表或别的会话。
// 以前是等固定 600ms 再发事件，对应的聊天室那时不可见就直接丢了：来电条消失、通话界面不出来。
// 现在先记下这通电话，由对应聊天室在自己真正可见时取走。

export type AcceptedCallType = "voice" | "video";

export const ACCEPTED_CALL_EVENT = "accepted-call-pending";
/** 这么久还没有聊天室来接就作废，免得很久之后点开会话突然弹出通话 */
const ACCEPTED_CALL_TTL_MS = 15_000;

let pending: { sessionId: string; type: AcceptedCallType; at: number } | null = null;

export function handOffAcceptedCall(sessionId: string, type: AcceptedCallType): void {
    pending = { sessionId, type, at: Date.now() };
    window.dispatchEvent(new CustomEvent(ACCEPTED_CALL_EVENT));
}

export function peekAcceptedCall(sessionId: string, now = Date.now()): AcceptedCallType | null {
    if (!pending || pending.sessionId !== sessionId) return null;
    if (now - pending.at > ACCEPTED_CALL_TTL_MS) {
        pending = null;
        return null;
    }
    return pending.type;
}

/** 取走这通电话；取过就清掉，同一会话挂着两个聊天室时只有一个会接起来。 */
export function takeAcceptedCall(sessionId: string): AcceptedCallType | null {
    const type = peekAcceptedCall(sessionId);
    if (type) pending = null;
    return type;
}
