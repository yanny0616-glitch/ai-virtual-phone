// Exercise the real log store and usage SDK dispatch with isolated browser storage.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../', import.meta.url);
const read = file => fs.readFileSync(new URL(file, root), 'utf8');
function load(file, globals, exports) {
    const source = stripTypeScriptTypes(read(file))
        .replace(/^import\s[\s\S]*?;\s*$/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const )/g, '');
    return vm.runInNewContext(`${source}\n;({${exports}})`, globals);
}
const kv = new Map();
const globals = {
    window: {}, Date, registerKvMigration() {}, recordTokenCalibration() {},
    kvGet: key => kv.get(key) ?? null,
    kvSet: (key, value) => kv.set(key, value),
    kvRemove: key => kv.delete(key),
};
const stats = load('lib/api-usage-stats.ts', globals, 'recordApiUsage,getApiUsageDays,USAGE_MAX_DAYS');
const store = load('lib/api-log-store.ts', { ...globals, ...stats },
    'pushApiLog,getApiLogs,getQaApiLogs,getUsageApiLogs,getUsageApiLog,getApiLogCapacity,setApiLogCapacity,API_LOG_CAPACITY_OPTIONS,clearApiLogs,clearQaApiLogs');
const runner = read('components/app-market/custom-app-runner.tsx');
const dispatchSource = runner.slice(runner.indexOf('    if (action === "usage.readDaily")'), runner.indexOf('    if (action === "characters.list")'));
assert.ok(dispatchSource.includes('usage.readLogDetail'));
const permissions = new Set(['usage.read', 'usage.logs', 'usage.settings']);
const dispatch = vm.runInNewContext(stripTypeScriptTypes(`(function(action: string, record: Record<string, unknown> = {}) {${dispatchSource}})`), {
    ...store, ...stats,
    requirePermission(permission) { if (!permissions.has(permission)) throw new Error(`Missing ${permission}`); },
    resolveUsageSourceNames: sources => Object.fromEntries([...sources].map(source => [source, source === 'qa' ? '工坊' : source])),
});
let checks = 0;
function test(name, fn) { fn(); checks++; console.log('PASS', name); }
function entry(channel, index) {
    return {
        characterName: channel === 'qa' ? '工坊' : '小卷',
        source: channel === 'qa' ? 'qa' : 'mascot', channel,
        model: 'test-model', messages: [{ role: 'user', content: `prompt ${index}` }],
        rawResponse: `reply ${index}`, reasoning: 'reasoning',
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    };
}
test('19 workshop and 9 ordinary calls are readable without counting usage twice', () => {
    for (let i = 0; i < 19; i++) store.pushApiLog(entry('qa', i));
    for (let i = 0; i < 9; i++) store.pushApiLog(entry('chat', i));
    const before = JSON.stringify(stats.getApiUsageDays({ days: 1 }));
    const result = dispatch('usage.readLogs', { limit: 500 });
    assert.equal(result.total, 28);
    assert.equal(result.logs.filter(log => log.source === 'qa').length, 19);
    assert.equal(store.getApiLogs().length, 9);
    assert.equal(store.getQaApiLogs().length, 19);
    assert.equal(JSON.stringify(stats.getApiUsageDays({ days: 1 })), before);
    assert.equal(stats.getApiUsageDays({ days: 1 })[0].bySource.qa.calls, 19);
});
test('Workshop statistics drilldown, source filter and detail all find the same logs', () => {
    const result = dispatch('usage.readLogs', { characterName: '工坊', source: 'qa', limit: 500 });
    assert.equal(result.logs.length, 19);
    const log = result.logs[0];
    assert.equal(log.sourceName, '工坊');
    assert.equal(log.messages, undefined);
    assert.equal(log.rawResponse, undefined);
    const detail = dispatch('usage.readLogDetail', { id: log.id });
    assert.equal(detail.usage.total_tokens, 110);
    assert.ok(detail.messages[0].content.startsWith('prompt '));
    assert.ok(detail.rawResponse.startsWith('reply '));
    assert.equal(detail.reasoning, 'reasoning');
    assert.equal(dispatch('usage.readLogDetail', { id: 'missing' }), null);
});
test('Role IDs and failure filters remain effective with both channels', () => {
    store.pushApiLog({ ...entry('chat', 30), characterId: 'role-qa-name', characterName: '工坊' });
    store.pushApiLog({ ...entry('qa', 31), failed: true });
    assert.equal(dispatch('usage.readLogs', { source: 'qa', failedOnly: true }).total, 1);
    const result = dispatch('usage.readLogs', { characterId: 'role-qa-name' });
    assert.equal(result.total, 1);
    assert.equal(result.logs[0].source, 'mascot');
});
test('Metadata and detail still require their respective permissions', () => {
    permissions.delete('usage.logs');
    assert.ok(dispatch('usage.readLogs').logs.length);
    assert.throws(() => dispatch('usage.readLogDetail', { id: store.getQaApiLogs()[0].id }), /Missing usage.logs/);
    permissions.add('usage.logs');
    permissions.delete('usage.read');
    assert.throws(() => dispatch('usage.readLogs'), /Missing usage.read/);
    permissions.add('usage.read');
});
test('Merged order uses actual timestamps even when logs use different timezone offsets', () => {
    kv.set('ai_phone_api_logs_v1', JSON.stringify([{ ...entry('chat', 1), id: 'middle', timestamp: '2026-09-07T00:30:00Z' }]));
    kv.set('ai_phone_qa_api_logs_v1', JSON.stringify([
        { ...entry('qa', 2), id: 'older', timestamp: '2026-09-07T08:00:00+08:00' },
        { ...entry('qa', 3), id: 'newer', timestamp: '2026-09-07T09:00:00+08:00' },
    ]));
    assert.deepEqual(Array.from(dispatch('usage.readLogs').logs, log => log.id), ['newer', 'middle', 'older']);
});
test('Merged capacity, settings and details agree while original rings remain intact', () => {
    const workshopId = store.getQaApiLogs()[0].id;
    kv.set('ai_phone_qa_api_logs_v1', JSON.stringify(store.getQaApiLogs().map(log => ({ ...log, timestamp: '2000-01-01T00:00:00Z' }))));
    for (let i = 0; i < 55; i++) store.pushApiLog(entry('chat', i));
    const result = dispatch('usage.setSettings', { logCapacity: 50 });
    assert.equal(result.logCount, 50);
    assert.equal(dispatch('usage.readLogs', { limit: 500 }).logs.length, 50);
    assert.equal(dispatch('usage.getSettings').logCount, 50);
    assert.equal(dispatch('usage.getSettings').logChars, JSON.stringify(store.getUsageApiLogs()).length);
    assert.equal(store.getQaApiLogs().length, 2);
    assert.equal(dispatch('usage.readLogs', { limit: 500 }).logs.some(log => log.id === workshopId), false);
    assert.equal(dispatch('usage.readLogDetail', { id: workshopId }).id, workshopId);
});
test('Clearing ordinary logs preserves workshop logs and never removes daily usage', () => {
    const before = JSON.stringify(stats.getApiUsageDays({ days: 1 }));
    store.clearApiLogs();
    assert.equal(dispatch('usage.readLogs').total, 2);
    store.clearQaApiLogs();
    assert.equal(dispatch('usage.readLogs').total, 0);
    assert.equal(JSON.stringify(stats.getApiUsageDays({ days: 1 })), before);
});
test('Duration reaches the log list, and the daily average only counts timed successes', () => {
    kv.clear();
    store.pushApiLog({ ...entry('chat', 1), durationMs: 2000 });
    store.pushApiLog({ ...entry('chat', 2), durationMs: 4000 });
    store.pushApiLog({ ...entry('chat', 3), durationMs: 500000, failed: true });
    store.pushApiLog(entry('chat', 4));
    const day = stats.getApiUsageDays({ days: 1 })[0];
    assert.equal(day.calls, 3);
    assert.equal(day.failedCalls, 1);
    assert.equal(day.durationMs, 6000);
    assert.equal(day.timedCalls, 2);
    assert.equal(day.byModel['test-model'].durationMs, 6000);
    assert.deepEqual(Array.from(dispatch('usage.readLogs').logs, log => log.durationMs), [undefined, 500000, 4000, 2000]);
});
test('Days stored before timing existed read back as zero instead of NaN', () => {
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const old = { calls: 2, failedCalls: 0, promptTokens: 10, completionTokens: 1, totalTokens: 11 };
    kv.set('ai_phone_api_usage_stats_v1', JSON.stringify([{ date, ...old, byModel: { 'test-model': old }, bySource: {}, byCharacter: {} }]));
    assert.equal(stats.getApiUsageDays({ days: 1 })[0].timedCalls, 0);
    store.pushApiLog({ ...entry('chat', 1), durationMs: 1500 });
    const day = stats.getApiUsageDays({ days: 1 })[0];
    assert.equal(day.durationMs, 1500);
    assert.equal(day.byModel['test-model'].timedCalls, 1);
});
test('Every place that writes a log also records how long the call took', () => {
    let sites = 0;
    for (const file of ['lib/chat-engine.ts', 'lib/qa-agent-engine.ts', 'lib/api-helpers.ts', 'lib/simple-llm-stream.ts']) {
        for (const match of read(file).matchAll(/^( *)pushApiLog\(\{\n[\s\S]*?\n\1\}\);/gm)) {
            sites++;
            assert.match(match[0], /\bdurationMs\b/, `${file} 有一处 pushApiLog 没带 durationMs`);
        }
    }
    assert.ok(sites >= 14, `只找到 ${sites} 处写日志`);
});
{
    const pushed = [];
    const stream = load('lib/simple-llm-stream.ts', {
        Date, TextDecoder, console: { warn() {} }, Error,
        pushApiLog: log => pushed.push(log),
        buildSimpleLLMRequest: () => ({ url: 'x', headers: {}, body: '{}', providerKind: 'openai-compatible' }),
        parseProviderStreamDelta: (_kind, data) => data, extractFinishReason: () => undefined, extractUsage: () => undefined,
        isTruncationFinishReason: () => false, describeEmptyLLMResponse: () => '空内容',
        stripHallucinatedTimestamps: text => text, stripReasoningMarkup: text => text,
        createSseJsonParser: () => ({ pushEvent: text => [JSON.parse(text)], flush: () => [] }),
        simpleLLMCall: async () => ({ content: null, error: 'fallback' }),
        fetch: async () => ({ ok: true, body: { getReader: () => reader } }),
    }, 'simpleLLMCallPreferStream');
    let reader;
    const run = async (steps, signal) => {
        pushed.length = 0;
        reader = { async read() {
            await new Promise(resolve => setTimeout(resolve, 15));
            const step = steps.shift();
            if (step instanceof Error) throw step;
            return step ? { done: false, value: new TextEncoder().encode(`${JSON.stringify(step)}\n\n`) } : { done: true };
        } };
        await stream.simpleLLMCallPreferStream({ defaultModel: 'm' }, [{ role: 'user', content: 'hi' }], { signal });
        assert.equal(pushed.length, 1);
        return pushed[0];
    };
    const ok = await run([{ content: '你好' }]);
    const broken = await run([{ content: '你' }, new Error('断了')]);
    const empty = await run([{ reasoning: ' ' }]);
    const stopped = await run([{ content: '你' }, new Error('aborted')], { aborted: true });
    test('Background streams are timed, and broken or empty ones are marked failed', () => {
        assert.ok(ok.durationMs >= 25 && !ok.failed, JSON.stringify(ok));
        assert.ok(broken.failed && broken.durationMs >= 25, JSON.stringify(broken));
        assert.ok(empty.failed && empty.durationMs >= 25, JSON.stringify(empty));
        assert.ok(!stopped.failed && stopped.durationMs === undefined, JSON.stringify(stopped));
    });
}
console.log(`Passed ${checks} usage log regression checks.`);
