// 聊天手感：格式自愈、撤回 / 表情回应 / 引用对准、打字节奏三档。纯函数层面的回归检查。
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

const read = p => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const js = s => stripTypeScriptTypes(s).replace(/^import\s[\s\S]*?;\s*$/gm, '').replace(/^export /gm, '');
const load = (file, names) => {
  const c = vm.createContext({});
  vm.runInContext(js(read(file)) + `\nglobalThis.api={${names.join(',')}};`, c);
  return c.api;
};

// ── 格式自愈 ──
const repair = load('lib/reply-format-repair.ts', ['stripFormatMetaTalk', 'rejoinBrokenLines']);
assert.equal(repair.stripFormatMetaTalk('Writing the JSON lines:\n今天好累\n\n想你了'), '今天好累\n\n想你了');
assert.equal(repair.stripFormatMetaTalk('1. 按格式输出聊天消息\n嗯嗯\n\n吃了吗'), '嗯嗯\n\n吃了吗');
assert.equal(repair.stripFormatMetaTalk('我跟你说：\n明天见'), '我跟你说：\n明天见', '普通冒号句保留');
assert.equal(repair.stripFormatMetaTalk('Let me write:\nHere is the output:'), 'Let me write:\nHere is the output:', '删一半以上视为误判');
assert.equal(repair.stripFormatMetaTalk('[表情包:开心]\n好'), '[表情包:开心]\n好');
console.log('PASS 格式说明行被剥掉，普通台词和指令行保留');

assert.equal(repair.rejoinBrokenLines('再\n把咱们赏月的心情\n给搅了'), '再把咱们赏月的心情给搅了');
assert.equal(repair.rejoinBrokenLines('你是不是\n不想理我了\n吗'), '你是不是\n不想理我了吗');
assert.equal(repair.rejoinBrokenLines('床前明月光\n疑是地上霜'), '床前明月光\n疑是地上霜', '诗句分行保留');
assert.equal(repair.rejoinBrokenLines('哈哈哈\n笑死'), '哈哈哈\n笑死');
assert.equal(repair.rejoinBrokenLines('我回来了\n给你带了奶茶'), '我回来了\n给你带了奶茶', '上一句已收尾不接');
assert.equal(repair.rejoinBrokenLines('好啊。\n的确'), '好啊。\n的确', '标点结尾不接');
assert.equal(repair.rejoinBrokenLines('see you\ntomorrow'), 'see you tomorrow');
assert.equal(repair.rejoinBrokenLines('OK\nSee you'), 'OK\nSee you');
console.log('PASS 断开的半句接回，诗、刻意分行、收尾句保留');

// ── 撤回 / 表情回应 / 引用 ──
const actions = load('lib/chat-reply-actions.ts', ['extractReplyRoundActions', 'findRecallTarget', 'findReactionTarget', 'findQuoteTarget', 'addReaction']);
{
  const r = actions.extractReplyRoundActions('我想你了\n\n[撤回:我想你了]\n\n没什么\n\n[回应:😂|你个笨蛋]\n\n[回应:好的]\n\n[撤回:没什么]');
  assert.deepEqual(JSON.parse(JSON.stringify(r.actions)), [
    { kind: 'recall', text: '我想你了' },
    { kind: 'react', emoji: '😂', target: '你个笨蛋' },
  ], '一轮一次撤回，非 emoji 回应丢掉');
  assert.equal(r.text.replace(/\n+/g, '|').replace(/^\||\|$/g, ''), '我想你了|没什么');
  assert.deepEqual(JSON.parse(JSON.stringify(actions.extractReplyRoundActions('[回应：👍]').actions)), [{ kind: 'react', emoji: '👍', target: '' }]);
}
{
  const now = Date.parse('2026-11-22T10:00:00Z');
  const at = m => new Date(now - m * 60000).toISOString();
  const msgs = [
    { id: 'a1', role: 'assistant', content: '我想你了', createdAt: at(30) },
    { id: 'u1', role: 'user', content: '你个笨蛋！', createdAt: at(3) },
    { id: 'a2', role: 'assistant', content: '我想你了……', createdAt: at(1) },
    { id: 'u2', role: 'user', content: '在吗', createdAt: at(0.5) },
    { id: 's1', role: 'system', content: '我想你了', createdAt: at(0.2) },
  ];
  assert.equal(actions.findRecallTarget(msgs, '我想你了', now)?.id, 'a2', '撤最新一条，忽略标点');
  assert.equal(actions.findRecallTarget(msgs.slice(0, 2), '我想你了', now), null, '超过 10 分钟不撤');
  assert.equal(actions.findRecallTarget([{ ...msgs[2], isRetracted: true }], '我想你了', now), null);
  assert.equal(actions.findReactionTarget(msgs, '笨蛋')?.id, 'u1');
  assert.equal(actions.findReactionTarget(msgs, '')?.id, 'u2', '没给片段贴最新一条');
  assert.equal(actions.findReactionTarget(msgs, '对不上'), null);
  assert.equal(actions.findQuoteTarget(msgs, '你个笨蛋')?.id, 'u1');
  assert.equal(actions.findQuoteTarget(msgs, '不存在的话'), null);
  assert.equal(actions.addReaction([{ emoji: '😂' }], '😂', 'b'), null, '同一个表情不重复');
  assert.equal(actions.addReaction([{ emoji: '1' }, { emoji: '2' }, { emoji: '3' }], '😂', 'b').length, 3);
}
console.log('PASS 撤回 / 表情回应 / 引用按原话反查目标');

// ── 打字节奏三档 ──
const plugin = (await import('../chat-plugins/typing-rhythm.js')).default;
const setupPlugin = (overrides = {}) => {
  const settings = Object.fromEntries(plugin.manifest.settings.map(s => [s.key, s.default]));
  Object.assign(settings, { jitter: 0, charsPerSec: 5 }, overrides);
  let fn;
  plugin.setup({ system: { settings: { get: k => settings[k] } }, hooks: { transform: (_p, f) => { fn = f; return () => {}; } } });
  return p => fn({ index: 1, total: 3, content: '我今天其实有点不开心', streamed: false, delayMs: 800, cancelled: false, ...p });
};
{
  const realRandom = Math.random;
  Math.random = () => 0.99; // 不触发停顿
  const pace = setupPlugin();
  const normal = pace({});
  const fast = pace({ tempo: 'fast' });
  const slow = pace({ tempo: 'slow' });
  assert.equal(normal.delayMs, 2000, '普通档总时长和 1.x 相同（10 字 ÷ 5 字/秒）');
  assert.equal(normal.pauseMs, 400);
  assert.ok(fast.delayMs < normal.delayMs && slow.delayMs > normal.delayMs, `快 ${fast.delayMs} < 普通 ${normal.delayMs} < 慢 ${slow.delayMs}`);
  assert.ok(slow.pauseMs >= 900, '慢档先沉默一阵');
  assert.equal(slow.stallMs, undefined);
  Math.random = () => 0.01; // 触发停顿
  const stalled = pace({ tempo: 'slow' });
  assert.ok(stalled.stallMs > 0 && stalled.stallAtMs > 0, '慢档会打到一半停下');
  assert.ok(stalled.pauseMs + stalled.stallAtMs + stalled.stallMs <= stalled.delayMs);
  assert.equal(pace({ tempo: 'fast' }).stallMs, undefined, '快档从不停顿');
  const off = setupPlugin({ tempoEnabled: false })({ tempo: 'slow' });
  assert.equal(off.delayMs, 2000, '关掉快慢后按普通算');
  const capped = setupPlugin({ maxDelayMs: 3000 })({ tempo: 'slow', content: '这是一条特别特别长的消息'.repeat(6) });
  assert.ok(capped.delayMs <= 6000, '慢档最多多等 3 秒');
  Math.random = realRandom;
}
console.log('PASS 快 / 普通 / 慢三档时长与停顿');

// ── 宿主按拆分执行：沉默和停顿期间藏起「正在输入」 ──
{
  const src = read('components/chat/chat-room.tsx');
  const start = src.indexOf('    const paceBubbleReveal = '), end = src.indexOf('\n    // Helper:', start);
  assert.ok(start >= 0 && end > start);
  const delays = [], holds = [];
  const c = vm.createContext({
    session: { id: 's', contactId: 'c' },
    getChatPluginRuntime: () => ({ ensureReady: async () => {} }),
    runChatPluginTransform: async (_p, p) => ({ ...p, delayMs: 5000, pauseMs: 1000, stallAtMs: 1500, stallMs: 1000 }),
    abortableDelay: async ms => { delays.push(ms); },
    setTypingHold: v => holds.push(v),
  });
  vm.runInContext(js(src.slice(start, end)) + '\nglobalThis.pace=paceBubbleReveal;', c);
  await c.pace({ content: 'x', index: 1, total: 2, responseBatchId: 'b' }, false);
  assert.deepEqual(delays, [1000, 1500, 1000, 1500]);
  assert.deepEqual(holds, [true, false, true, false, false]);
}
console.log('PASS 宿主按「沉默 → 打字 → 停一下 → 打完」执行');

// ── 草稿与「正在输入」（聊天列表用）──
{
  const kv = new Map(), events = [];
  const c = vm.createContext({
    kvGet: k => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v), kvRemove: k => kv.delete(k),
    window: { dispatchEvent: e => events.push(e.detail.sessionId) }, CustomEvent: class { constructor(t, o) { this.detail = o.detail; } },
    Date,
  });
  vm.runInContext(js(read('lib/chat-live-status.ts')) + '\nglobalThis.api={loadChatDraft,saveChatDraft,setSessionGenerating,isSessionGenerating};', c);
  const a = c.api;
  a.saveChatDraft('s1', '晚上吃什么');
  assert.equal(a.loadChatDraft('s1'), '晚上吃什么');
  a.saveChatDraft('s1', '晚上吃什么');
  assert.equal(events.length, 1, '内容没变不重复广播');
  a.saveChatDraft('s1', '   ');
  assert.equal(a.loadChatDraft('s1'), '', '空白等于清除');
  assert.equal(kv.size, 0);
  a.setSessionGenerating('s1', true);
  assert.equal(a.isSessionGenerating('s1'), true);
  assert.equal(a.isSessionGenerating('s1', Date.now() + 6 * 60 * 1000), false, '超过 5 分钟当残留');
  a.setSessionGenerating('s2', true); a.setSessionGenerating('s2', false);
  assert.equal(a.isSessionGenerating('s2'), false);
  assert.deepEqual(events, ['s1', 's1', 's1', 's2', 's2']);
}
console.log('PASS 草稿存取清除、「正在输入」开关与过期');

// ── 已读时刻 ──
{
  const kv = new Map();
  const c = vm.createContext({ kvGet: k => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v), kvRemove: k => kv.delete(k), Date, Number });
  vm.runInContext(js(read('lib/chat-live-status.ts')) + '\nglobalThis.api={markSessionReadNow,getSessionReadAt};', c);
  assert.equal(c.api.getSessionReadAt('s1'), 0, '没开始生成过就是未读');
  c.api.markSessionReadNow('s1', 1234);
  assert.equal(c.api.getSessionReadAt('s1'), 1234);
  kv.set('chat-read-at:s2', 'oops');
  assert.equal(c.api.getSessionReadAt('s2'), 0, '坏值当没读');
}
console.log('PASS 已读时刻存取');

// ── 引用带前后文 ──
{
  const ctx = actions.buildQuoteContext ?? load('lib/chat-reply-actions.ts', ['buildQuoteContext']).buildQuoteContext;
  const msgs = [
    { id: 'a', role: 'user', content: '周末去爬山吗', createdAt: '' },
    { id: 't', role: 'system', content: '提示', createdAt: '', mediaType: 'system_instruction' },
    { id: 'b', role: 'assistant', content: '好啊，带上相机', createdAt: '' },
    { id: 'c', role: 'user', content: '那说定了'.repeat(15), createdAt: '' },
  ];
  assert.equal(ctx(msgs, 'b', '我', '阿澄'), `前一句 我：周末去爬山吗；后一句 我：${'那说定了'.repeat(10)}…`, '跳过系统消息，长句截断');
  assert.equal(ctx(msgs, 'a', '我', '阿澄'), '后一句 阿澄：好啊，带上相机');
  assert.equal(ctx(msgs, 'zz', '我', '阿澄'), '');
}
console.log('PASS 引用记下被引那句的前后各一句');

// ── 重 Roll 撤销：时间窗 + 变量退回 ──
{
  const undo = read('lib/chat-reroll-undo.ts');
  const c = vm.createContext({ Date, Math, Number });
  vm.runInContext(js(undo.slice(undo.indexOf('export type RerollWindow'), undo.indexOf('const isOffline'))) + '\nglobalThis.api={rerollWindow,inWindow};', c);
  const T = Date.parse('2026-11-22T10:00:00Z'), iso = ms => new Date(ms).toISOString();
  const kept = [{ createdAt: iso(T - 2 * 3600e3) }];
  const removed = [{ createdAt: iso(T) }, { createdAt: iso(T + 5000) }];
  const win = c.api.rerollWindow(kept, removed, T + 3600e3);
  assert.equal(win.since, T - 5 * 60e3, '往前最多看 5 分钟（生成中就执行的工具）');
  assert.equal(win.until, T + 5000 + 60e3, '往后 1 分钟（气泡落盘后才生效的指令）');
  assert.equal(c.api.rerollWindow([{ createdAt: iso(T - 60e3) }], removed, T + 3600e3).since, T - 60e3, '不早于留下的最后一条');
  assert.equal(c.api.rerollWindow(kept, removed, T + 10e3).until, T + 10e3, '不晚于现在，新一轮的东西不会被认领');
  assert.equal(c.api.rerollWindow(kept, [], T), null);
}
{
  const vars = new Map(), defsKv = new Map();
  const key = (n, s, t) => `${s}:${t ?? ''}:${n}`;
  const c = vm.createContext({
    Date, Math, Number, String, JSON, Array,
    kvGet: k => defsKv.get(k) ?? null, kvSet: (k, v) => defsKv.set(k, v), registerKvMigration() {},
    window: { dispatchEvent() {} }, CustomEvent: class {},
    getChatPluginVar: (n, s, t) => vars.has(key(n, s, t)) ? vars.get(key(n, s, t)) : null,
    setChatPluginVar: (n, v, s, t) => vars.set(key(n, s, t), v),
    unsetChatPluginVar: (n, s, t) => vars.delete(key(n, s, t)),
    listChatPluginVars: () => ({}),
  });
  vm.runInContext(js(read('lib/chat-variables.ts')).replace(/^export \{[^}]*\};?$/m, '') + '\nglobalThis.api={revertAiVarChanges,readChatVar,loadChatVarDefs};', c);
  const def = (id, name, history) => ({ id, name, scope: 'session', targetId: 's', kind: 'number', desc: '', rule: '', ai: true, history, createdAt: 0 });
  defsKv.set('chat_var_defs_v1', JSON.stringify([
    def('d1', '心情', [{ at: 200, from: '6', to: '8', by: 'ai', why: '' }, { at: 150, from: '5', to: '6', by: 'ai', why: '' }, { at: 50, from: '4', to: '5', by: 'ai', why: '' }]),
    def('d2', '信任', [{ at: 180, from: '1', to: '2', by: 'ai', why: '' }]),
    def('d3', '体力', [{ at: 170, from: '3', to: '9', by: 'user', why: '' }]),
  ]));
  vars.set(key('心情', 'session', 's'), 8); vars.set(key('信任', 'session', 's'), 7); vars.set(key('体力', 'session', 's'), 9);
  const restore = c.api.revertAiVarChanges('s', undefined, 100, 300);
  assert.equal(vars.get(key('心情', 'session', 's')), 5, '窗口里两笔一起退回到最早的 from');
  assert.equal(vars.get(key('信任', 'session', 's')), 7, '之后又被改过的不动');
  assert.equal(vars.get(key('体力', 'session', 's')), 9, '用户自己改的不动');
  assert.deepEqual(c.api.loadChatVarDefs()[0].history.map(h => h.at), [50], '历史里拿掉退回的几笔');
  restore();
  assert.equal(vars.get(key('心情', 'session', 's')), 8, '新回复没出来就放回去');
  assert.deepEqual(c.api.loadChatVarDefs()[0].history.map(h => h.at), [200, 150, 50]);
}
console.log('PASS 重 Roll 时间窗、变量退回与放回');

// ── 好感插件：只在 reroll 删除时退账 ──
{
  const on = new Map(), transforms = new Map(), store = new Map(), variables = new Map();
  const src = read('chat-plugins/affection-ledger.js').replace('export default', 'globalThis.plugin =');
  const p = vm.runInNewContext(src + '\nplugin;', { Date, Math, Number, String, JSON, Array, Object, console });
  p.setup({
    hooks: { transform: (pt, fn) => transforms.set(pt, fn), on: (ev, fn) => { on.set(ev, fn); return () => {}; } },
    data: { sessions: { get: () => ({ id: 's', contactId: 'c' }) }, variables: { get: k => variables.get(k), set: (k, v) => variables.set(k, v) } },
    system: { settings: { get: () => undefined }, storage: { get: k => store.get(k), set: (k, v) => store.set(k, v), remove: k => store.delete(k) } },
    ui: { injectCSS() {}, slot() {}, toast() {} },
  });
  transforms.get('llm.response')({ sessionId: 's', text: '好呀\n[内心]有点开心\n好感 +2|被夸了[/内心]' });
  transforms.get('message.beforePersist')({ message: { id: 'm1', role: 'assistant', sessionId: 's' } });
  const score = () => variables.get('affection').score;
  const after = score();
  on.get('message.deleted')({ id: 'm1', sessionId: 's' });
  assert.equal(score(), after, '普通删除（清空聊天）不动账');
  on.get('message.deleted')({ id: 'm1', sessionId: 's', reason: 'reroll' });
  assert.equal(score(), after - 2, '重 Roll 退回这一轮的好感');
  assert.equal(variables.get('affection').history.length, 0);
  on.get('message.deleted')({ id: 'm1', sessionId: 's', reason: 'reroll' });
  assert.equal(score(), after - 2, '同一轮只退一次');
}
console.log('PASS 好感插件：重 Roll 退账，清空聊天不动');
