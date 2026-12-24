// 流畅度修复的回归：结果必须和原来的算法一致，只是少做重复的活。
// 跑的是真实模块，只替换浏览器接口；不联网，不需要构建。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const quiet = { log() {}, warn() {}, error() {}, info() {} };
let checks = 0;
async function test(name, fn) { await fn(); checks++; console.log('PASS', name); }

/** 加载真实模块：import 进来的名字默认换成空函数，需要行为的用 globals 覆盖。 */
function load(file, globals, expose) {
    const importRe = /^import\s[\s\S]*?;\s*$/gm;
    const source = fs.readFileSync(new URL(file, root), 'utf8');
    const stubs = {};
    for (const [statement] of source.matchAll(importRe)) {
        for (const raw of statement.match(/\{([\s\S]*?)\}/)?.[1].split(',') ?? []) {
            const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop();
            if (name) stubs[name] = () => undefined;
        }
    }
    const src = stripTypeScriptTypes(source.replace(importRe, ''), { mode: 'transform' })
        .replace(/\bexport\s+(?=(?:async\s+)?function|const |let |class )/g, '').replace(/^export\s*\{[^}]*\}.*$/gm, '');
    // 不用 vm 沙箱：沙箱里每次访问全局变量都很慢，测出来的耗时不能看
    const scope = { console: quiet, ...stubs, ...globals };
    return vm.compileFunction(`${src}\nreturn {${expose}};`, Object.keys(scope))(...Object.values(scope));
}

// ── 会话列表扫描 ──
const chat = load('lib/chat-storage.ts', { window: undefined, isGroupAdminNotice: () => false },
    'getLastVisibleSessionMessages,getLastVisibleSessionMessage,getSortedSessionMessages,isSessionPreviewCandidate,seed(m){_messagesCache=m;}');
let seedValue = 7;
const random = n => { seedValue = (seedValue * 1103515245 + 12345) % 2147483648; return seedValue % n; };
function makeMessages(count, sessions, orderMode) {
    const next = new Map();
    return Array.from({ length: count }, (_, i) => {
        const sessionId = `s${random(sessions)}`;
        const order = next.get(sessionId) ?? 0; next.set(sessionId, order + 1);
        const kind = random(10);
        return {
            id: `m${i}`, sessionId, role: kind === 0 ? 'tool' : 'assistant', content: kind === 1 ? '' : `第 ${i} 条`,
            createdAt: new Date(1.7e12 + random(5000) * 1000).toISOString(),
            ...(kind === 2 ? { silentUpdate: true } : {}), ...(kind === 3 ? { mediaType: 'tool_call' } : {}), ...(kind === 4 ? { isRetracted: true } : {}),
            ...(orderMode === 'all' || (orderMode === 'mixed' && random(3)) ? { order: random(20) === 0 ? order - 1.5 : order } : {}),
        };
    });
}
const oldLast = sessionId => {
    const sorted = chat.getSortedSessionMessages(sessionId);
    for (let i = sorted.length - 1; i >= 0; i--) if (chat.isSessionPreviewCandidate(sorted[i])) return sorted[i];
    return null;
};
await test('会话最后一条：和原来「筛选 + 排序」的结果逐个会话一致（含新旧数据混杂）', () => {
    for (const mode of ['all', 'none', 'mixed']) for (let round = 0; round < 30; round++) {
        chat.seed(makeMessages(300, 8, mode));
        const all = chat.getLastVisibleSessionMessages();
        for (let i = 0; i < 9; i++) {
            const expected = oldLast(`s${i}`)?.id;
            assert.equal(all.get(`s${i}`)?.id, expected, `${mode} 第 ${round} 轮 s${i}`);
            assert.equal(chat.getLastVisibleSessionMessage(`s${i}`)?.id, expected);
        }
    }
});
await test('会话最后一条：3 万条消息、30 个会话只扫一遍', () => {
    chat.seed(makeMessages(30_000, 30, 'all'));
    const best = run => Math.min(...Array.from({ length: 5 }, () => { const start = performance.now(); run(); return performance.now() - start; }));
    const before = best(() => { for (let i = 0; i < 30; i++) oldLast(`s${i}`); });
    const after = best(() => chat.getLastVisibleSessionMessages());
    console.log(`     原来 ${before.toFixed(0)}ms → 现在 ${after.toFixed(1)}ms`);
    assert.ok(after < before / 4);
});

// ── 聊天照片尺寸 ──
await test('聊天照片：普通照片缩小，长截图保住宽度，小图不动', () => {
    const { fitChatPhotoSize } = load('lib/image-data-url.ts', {}, 'fitChatPhotoSize');
    const fit = (w, h) => { const size = fitChatPhotoSize(w, h); return [size.width, size.height]; };
    assert.deepEqual(fit(4032, 3024), [1440, 1080]);
    assert.deepEqual(fit(3024, 4032), [1080, 1440]);
    assert.deepEqual(fit(1170, 2532), [1080, 2337]);
    assert.deepEqual(fit(1080, 4800), [1080, 4800]);
    assert.deepEqual(fit(800, 600), [800, 600]);
    const [w, h] = fit(1170, 20000);
    assert.equal(h, 6000); assert.ok(w > 300);
});

// ── 状态栏取色 ──
await test('状态栏取色：同一张背景只解码一次，读失败的下次重试', async () => {
    let decoded = 0; let broken = true;
    class Image { set src(url) { decoded++; queueMicrotask(() => (url === 'bad' && broken ? this.onerror() : this.onload())); } }
    const document = { createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(50 * 20 * 4).fill(255) }) }) }) };
    const { sampleImageColor } = load('lib/bg-tone.ts', { Image, document }, 'sampleImageColor');
    const big = `data:image/png;base64,${'A'.repeat(200_000)}`;
    const other = `${big.slice(0, 90_000)}${'B'.repeat(20_000)}${big.slice(110_000)}`;
    await Promise.all([sampleImageColor(big), sampleImageColor(big)]);
    await sampleImageColor(big);
    assert.equal(decoded, 1);
    await sampleImageColor(other);
    assert.equal(decoded, 2, '长度一样、内容不同的两张图不能混');
    assert.equal(await sampleImageColor('bad'), null);
    broken = false;
    assert.ok(await sampleImageColor('bad'));
});

// ── 显示正则 ──
await test('显示正则：重复渲染不重跑规则；带随机数、时间宏的不缓存', () => {
    let expanded = 0;
    const macroEngine = { expand: text => { expanded++; return text.replace('{{user}}', '我').replace('{{random}}', String(expanded)); } };
    const { createDisplayRegexRenderer, applyDisplayRegex } = load('lib/llm-prompt-assembler.ts', { matchesActiveTags: () => true }, 'createDisplayRegexRenderer,applyDisplayRegex');
    const rules = replaceString => [{ rules: [{ findRegex: '/苹果/g', replaceString, disabled: false, placement: [2], markdownOnly: true }] }];
    const context = () => ({ macroEngine, activeTags: [] });
    const render = createDisplayRegexRenderer(rules('{{user}}的梨'), context);
    assert.equal(render('吃苹果', 2), '吃我的梨');
    assert.equal(render('吃苹果', 2), applyDisplayRegex('吃苹果', rules('{{user}}的梨'), 2, context()));
    expanded = 0; render('吃苹果', 2); assert.equal(expanded, 0);
    assert.equal(render('吃苹果', 1), '吃苹果', '用户消息和角色消息的结果分开记');
    const dice = createDisplayRegexRenderer(rules('{{random}}'), context);
    assert.notEqual(dice('苹果', 2), dice('苹果', 2));
});

// ── 构建后补 backdrop-filter ──
await test('毛玻璃：none 也补上标准写法，已有标准写法的不动，多次书写取最后一个', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'float-backdrop-'));
    try {
        const file = path.join(dir, 'a.css');
        fs.writeFileSync(file, '.a{-webkit-backdrop-filter:blur(8px)}.b{-webkit-backdrop-filter:none!important}.c{-webkit-backdrop-filter:none;backdrop-filter:none}.d{-webkit-backdrop-filter:blur(2px);-webkit-backdrop-filter:none}.e{color:red}');
        execFileSync(process.execPath, [fileURLToPath(new URL('scripts/restore-backdrop-filter.mjs', root)), '--dir', dir]);
        assert.equal(fs.readFileSync(file, 'utf8'), '.a{-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);}.b{-webkit-backdrop-filter:none!important;backdrop-filter:none!important;}.c{-webkit-backdrop-filter:none;backdrop-filter:none}.d{-webkit-backdrop-filter:blur(2px);-webkit-backdrop-filter:none;backdrop-filter:none;}.e{color:red}');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\n${checks} 项流畅度检查通过`);
