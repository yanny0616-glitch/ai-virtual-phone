// 故障注入：本机数据库读不出来、写不进去时，绝不能拿空数据盖掉用户的记录，也不能把没存上当成存上了。
// 跑的是真实模块，只替换浏览器接口；不联网，不需要构建。
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../', import.meta.url);
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const read = file => fs.readFileSync(new URL(file, root), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (done, label) => { for (let i = 0; i < 200; i++) { if (done()) return; await tick(2); } throw new Error(`等不到：${label}`); };
let checks = 0;
async function test(name, fn) { await fn(); checks++; console.log('PASS', name); }

/** 加载真实模块：import 进来的名字默认换成空函数，需要行为的用 globals 覆盖。 */
function load(file, globals, expose) {
    const importRe = /^import\s[\s\S]*?;\s*$/gm;
    const source = read(file);
    const stubs = {};
    for (const [statement] of source.matchAll(importRe)) {
        const names = statement.match(/\{([\s\S]*?)\}/)?.[1].split(',') ?? [];
        for (const raw of names) {
            const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop();
            if (name) stubs[name] = () => undefined;
        }
    }
    const src = stripTypeScriptTypes(source.replace(importRe, ''), { mode: 'transform' })
        .replace(/\bexport\s+(?=(?:async\s+)?function|const |let |class )/g, '');
    const ctx = vm.createContext({ console: quiet, Date, Math, JSON, URL, Blob, AbortController, structuredClone, setTimeout, clearTimeout, ...stubs, ...globals });
    vm.runInContext(`${src}\nglobalThis.api={${expose}};`, ctx);
    return ctx.api;
}

/** 够用的 IndexedDB 替身：能让指定库「打不开」或「打开了但读不出来」。 */
function fakeIndexedDb(seed = {}) {
    const dbs = new Map(Object.entries(seed).map(([name, stores]) => [name, new Map(Object.entries(stores).map(([store, rows]) => [store, new Map(Object.entries(rows))]))]));
    const state = { failOpen: new Set(), failRead: new Set(), puts: 0 };
    const request = run => {
        const req = {};
        queueMicrotask(() => { try { req.result = run(); req.onsuccess?.(); } catch (error) { req.error = error; req.onerror?.(); } });
        return req;
    };
    const indexedDB = {
        open(name) {
            const req = {};
            setTimeout(() => {
                if (state.failOpen.has(name)) { req.error = new Error('UnknownError'); req.onerror?.(); return; }
                const existed = dbs.has(name);
                const stores = dbs.get(name) ?? new Map();
                let aborted = false;
                const db = {
                    objectStoreNames: Object.assign([], { contains: store => stores.has(store) }),
                    createObjectStore(store) { stores.set(store, new Map()); },
                    close() {},
                    transaction(store) {
                        const tx = { objectStore: () => ({
                            get: key => request(() => { if (state.failRead.has(name)) throw new Error('UnknownError'); return stores.get(store).get(key); }),
                            put: (value, key) => { state.puts++; stores.get(store).set(key ?? value.id, structuredClone(value)); },
                            openCursor() {
                                const rows = [...stores.get(store)];
                                const cursorReq = {};
                                const step = i => queueMicrotask(() => {
                                    if (state.failRead.has(name)) { cursorReq.error = new Error('UnknownError'); cursorReq.onerror?.(); return; }
                                    cursorReq.result = i < rows.length ? { primaryKey: rows[i][0], value: rows[i][1], continue: () => step(i + 1) } : null;
                                    cursorReq.onsuccess?.();
                                });
                                step(0);
                                return cursorReq;
                            },
                        }) };
                        setTimeout(() => tx.oncomplete?.(), 1);
                        return tx;
                    },
                };
                req.result = db;
                req.transaction = { abort() { aborted = true; } };
                if (!existed) req.onupgradeneeded?.({ oldVersion: 0 });
                if (aborted) { req.error = new Error('AbortError'); req.onerror?.(); return; }
                dbs.set(name, stores);
                for (const store of stores.keys()) db.objectStoreNames.push(store);
                req.onsuccess?.();
            }, 0);
            return req;
        },
    };
    return { indexedDB, dbs, state };
}

// ── 设置库：预设 / 世界书 / 正则 ──
function settingsHarness() {
    const rows = { presets: [{ id: 'mine', name: '我的预设' }], worldBooks: [{ id: 'wb' }], regexes: [{ id: 're' }] };
    const state = { fail: false, broken: false, writes: 0 };
    class Dexie {
        version() { return { stores: () => {
            for (const name of Object.keys(rows)) this[name] = {
                toArray: async () => {
                    // Dexie 的真实行为：打开失败后不会自己重连，必须先 close 复位
                    if (state.fail) state.broken = true;
                    if (state.broken) throw new Error('DatabaseClosedError');
                    return structuredClone(rows[name]);
                },
                count: async () => { if (state.fail || state.broken) { state.broken = true; throw new Error('DatabaseClosedError'); } return rows[name].length; },
                clear: async () => { state.writes++; rows[name] = []; },
                bulkPut: async next => { state.writes++; rows[name] = structuredClone(next); },
            };
        } }; }
        close(options) { if (options?.disableAutoOpen === false) state.broken = false; }
        async transaction(...args) { return args.at(-1)(); }
    }
    const ls = new Map([['ai_phone_settings_idb_migrated_v1', '1']]);
    const localStorage = { getItem: key => ls.get(key) ?? (/migrat/i.test(key) ? '1' : null), setItem: (k, v) => ls.set(k, v), removeItem: k => ls.delete(k) };
    const db = load('lib/settings-db.ts', { Dexie, window: { localStorage }, localStorage },
        'hydrateSettingsDb,isSettingsHydrated,readPresetsCache,writePresetsCache,readWorldBooksCache,writeWorldBooksCache,readRegexesCache,writeRegexesCache');
    return { db, rows, state };
}

await test('设置库读失败：不算读完、不写盘；下一次重试能真正读出来', async () => {
    const { db, rows, state } = settingsHarness();
    state.fail = true;
    await db.hydrateSettingsDb();
    assert.equal(db.isSettingsHydrated(), false);
    assert.equal(state.writes, 0);
    state.fail = false;
    await db.hydrateSettingsDb();
    assert.equal(db.isSettingsHydrated(), true);
    assert.deepEqual(plain(db.readPresetsCache()), rows.presets);
    assert.equal(state.writes, 0);
});

await test('设置库没读出来时，读取预设列表不会把内置预设写进去', async () => {
    const written = [];
    const make = hydrated => load('lib/settings-storage.ts', {
        window: { localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, dispatchEvent() {} },
        CustomEvent: class {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        readPresetsCache: () => [], writePresetsCache: next => written.push(next), isSettingsHydrated: () => hydrated,
        createBuiltinPreset: () => ({ id: 'builtin', builtIn: true, builtInVersion: 1, prompts: [] }),
    }, 'loadPresets');
    assert.ok(make(false).loadPresets().length > 0, '界面仍要有内置预设可用');
    assert.equal(written.length, 0);
    make(true).loadPresets();
    assert.equal(written.length, 1, '读完之后照常补写内置预设');
});

// ── 小卷 / 答疑聊天记录 ──
const oldSession = id => ({ id, title: '旧对话', createdAt: 1, updatedAt: 1, messages: [{ id: 'old', role: 'user', text: '旧消息', content: '旧消息', createdAt: '2026-01-01T00:00:00.000Z' }] });

await test('小卷聊天读失败：不覆盖磁盘；读通后新旧对话合并', async () => {
    const fake = fakeIndexedDb({ AiPhoneMascotDB: { chat: { state: { sessions: [oldSession('s-old')], activeSessionId: 's-old' } } } });
    fake.state.failRead.add('AiPhoneMascotDB');
    const store = load('lib/mascot-chat-store.ts', { indexedDB: fake.indexedDB, setTimeout: (fn, ms) => setTimeout(fn, ms >= 1000 ? 1e6 : ms).unref?.(), PAGE_GREETINGS: { desktop: '你好' }, CustomEvent: class {} },
        'hydrateMascotChat,appendMascotMessage,getMascotChatSnapshot');
    const disk = () => fake.dbs.get('AiPhoneMascotDB').get('chat').get('state');
    await store.hydrateMascotChat();
    await store.appendMascotMessage({ text: '读不出来时说的话' });
    await tick(20);
    assert.equal(fake.state.puts, 0, '没读到旧记录前不能写');
    assert.equal(disk().sessions[0].id, 's-old');
    fake.state.failRead.clear();
    await store.appendMascotMessage({ text: '第二句' });
    await until(() => fake.state.puts > 0, '合并后落盘');
    const ids = disk().sessions.map(session => session.id);
    assert.equal(ids.length, 2); assert.ok(ids.includes('s-old'));
    const snapshot = store.getMascotChatSnapshot();
    assert.notEqual(snapshot.activeSessionId, 's-old', '继续停在正在聊的那段');
    assert.deepEqual(plain(snapshot.messages.filter(msg => msg.role === 'user').map(msg => msg.text)), ['读不出来时说的话', '第二句']);
});

await test('答疑聊天打不开：不覆盖磁盘；读通后新旧对话合并', async () => {
    const fake = fakeIndexedDb({ AiPhoneQaDB: { qa: { state: { sessions: [oldSession('q-old')], activeSessionId: 'q-old' } } } });
    fake.state.failOpen.add('AiPhoneQaDB');
    const store = load('lib/qa-chat-store.ts', { indexedDB: fake.indexedDB, setTimeout: (fn, ms) => setTimeout(fn, ms >= 1000 ? 1e6 : ms).unref?.(), estimateQaEntryChars: () => 1, localStorage: { getItem: () => null } },
        'hydrateQaChat,createQaSession,getQaChatSnapshot');
    await store.hydrateQaChat();
    const fresh = store.createQaSession();
    await tick(20);
    assert.equal(fake.state.puts, 0);
    fake.state.failOpen.clear();
    store.createQaSession();
    await until(() => fake.state.puts > 0, '合并后落盘');
    const ids = fake.dbs.get('AiPhoneQaDB').get('qa').get('state').sessions.map(session => session.id);
    assert.ok(ids.includes('q-old') && ids.includes(fresh));
});

// ── 清理未引用素材 ──
function mediaHarness(modules, seed) {
    const fake = fakeIndexedDb(seed);
    const deleted = [];
    const kv = { hydrated: true };
    const api = load('lib/media-maintenance.ts', {
        indexedDB: fake.indexedDB, window: { localStorage: { length: 0, key: () => null, getItem: () => null }, indexedDB: fake.indexedDB }, localStorage: { length: 0, key: () => null, getItem: () => null },
        DATA_MODULES: modules, hydrateKvDb: async () => {}, isKvHydrated: () => kv.hydrated, kvEntries: () => [{ key: 'theme', value: 'wallpaper_kv' }], kvGet: () => null,
        estimateValueBytes: () => 10, deleteThemeAsset: async id => { deleted.push(id); }, collectThemeAssetIds: () => [], readThemeProfile: () => ({}),
        openIndexedDbAtLeast: name => new Promise((resolve, reject) => { const req = fake.indexedDB.open(name); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); }),
    }, 'cleanupOrphanThemeAssets,scanAllStorageStrings,StorageScanIncompleteError,THEME_DB_NAME,THEME_ASSET_STORE');
    return { ...api, fake, deleted, kv };
}
const themeDb = read('lib/media-maintenance.ts').match(/THEME_DB_NAME = "([^"]+)"/)[1];
const themeStore = read('lib/media-maintenance.ts').match(/THEME_ASSET_STORE = "([^"]+)"/)[1];
const mediaSeed = () => ({
    [themeDb]: { [themeStore]: { wallpaper_kv: { id: 'wallpaper_kv', dataUrl: 'x' }, sticker_chat: { id: 'sticker_chat', dataUrl: 'x' }, icon_skin_orphan: { id: 'icon_skin_orphan', dataUrl: 'x' } } },
    ChatRefs: { messages: { m1: { id: 'm1', content: 'asset://sticker_chat' } } },
});
const mediaModules = [{ sources: [{ type: 'indexeddb', dbName: 'ChatRefs' }, { type: 'indexeddb', dbName: 'NeverCreated' }] }];

await test('清理素材：全部扫到时只删真正没人用的，从没建过的库不算失败', async () => {
    const h = mediaHarness(mediaModules, mediaSeed());
    await h.cleanupOrphanThemeAssets();
    assert.deepEqual(h.deleted, ['icon_skin_orphan']);
    assert.equal(h.fake.dbs.has('NeverCreated'), false, '扫描不能顺手建出空库');
});
for (const mode of ['failOpen', 'failRead']) await test(`清理素材：有库${mode === 'failOpen' ? '打不开' : '读到一半断了'}时一个都不删`, async () => {
    const h = mediaHarness(mediaModules, mediaSeed());
    h.fake.state[mode].add('ChatRefs');
    await assert.rejects(h.cleanupOrphanThemeAssets(), error => error.name === 'StorageScanIncompleteError' && /没有清理/.test(error.message));
    assert.deepEqual(h.deleted, []);
});

// ── 存图 / 存记忆 ──
await test('存图、存记忆时数据库打不开会报错，不当成存好了', async () => {
    const broken = { window: {}, indexedDB: {}, openIndexedDbAtLeast: async () => { throw new Error('UnknownError'); } };
    const memory = load('lib/memory-storage.ts', broken, 'saveMemoryEntry');
    await assert.rejects(memory.saveMemoryEntry({ id: 'm', type: 'long' }), /没有保存/);
    const theme = load('lib/theme-storage.ts', broken, 'saveAssetRecord');
    await assert.rejects(theme.saveAssetRecord({ id: 'wallpaper_x' }), /没有保存成功/);
});

// ── 线下输入 ──
function offlineInput() {
    const kv = new Map();
    return { kv, ...load('lib/chat-offline-input.ts', { kvGet: key => kv.get(key) ?? null, kvSet: (key, value) => kv.set(key, value), kvRemove: key => kv.delete(key) },
        'loadOfflineInput,saveOfflineDraft,markOfflinePending,clearOfflinePending,reclaimOfflinePending') };
}
await test('线下长文：发出后没等到回复就退出，再进来还在，并且排在新打的字前面', async () => {
    const h = offlineInput();
    h.saveOfflineDraft('s', '写了很久的长文');
    h.markOfflinePending('s', '写了很久的长文');
    assert.deepEqual(plain(h.loadOfflineInput('s')), { draft: '', pending: '写了很久的长文' });
    h.saveOfflineDraft('s', '又补了一句');
    assert.equal(h.reclaimOfflinePending('s'), '写了很久的长文\n又补了一句');
    assert.deepEqual(plain(h.loadOfflineInput('s')), { draft: '写了很久的长文\n又补了一句', pending: '' });
    assert.equal(h.reclaimOfflinePending('s'), '写了很久的长文\n又补了一句', '重复进入不会越叠越多');
});
await test('线下长文：回复成功后不残留，各会话互不影响，坏数据不报错', async () => {
    const h = offlineInput();
    h.markOfflinePending('a', '一'); h.markOfflinePending('b', '二');
    h.clearOfflinePending('a');
    assert.equal([...h.kv.keys()].length, 1);
    assert.equal(h.loadOfflineInput('b').pending, '二');
    h.kv.set('chat-offline-input:c', '{坏的');
    assert.deepEqual(plain(h.loadOfflineInput('c')), { draft: '', pending: '' });
});

// ── 接听来电 ──
await test('接听来电：只交给对应会话、只接一次、过期作废', async () => {
    let now = 1000;
    const api = load('lib/accepted-call.ts', { window: { dispatchEvent() {} }, CustomEvent: class {}, Date: { now: () => now } }, 'handOffAcceptedCall,peekAcceptedCall,takeAcceptedCall');
    api.handOffAcceptedCall('s1', 'video');
    assert.equal(api.takeAcceptedCall('s2'), null);
    now += 5000;
    assert.equal(api.takeAcceptedCall('s1'), 'video');
    assert.equal(api.takeAcceptedCall('s1'), null);
    api.handOffAcceptedCall('s1', 'voice');
    now += 60_000;
    assert.equal(api.peekAcceptedCall('s1'), null);
});

// ── 名字里的特殊字符 ──
await test('小红书评论通知：名字带正则特殊字符不崩，前缀照常去掉', async () => {
    const source = read('components/xiaohongshu/xiaohongshu-app.tsx');
    const start = source.indexOf('function formatNotificationPreview');
    const body = source.slice(start, source.indexOf('function notificationMatchesMessagePanel', start));
    const ctx = vm.createContext({});
    vm.runInContext(`${stripTypeScriptTypes(body)}\nglobalThis.format=formatNotificationPreview;`, ctx);
    for (const actorName of ['小明', 'C++', '阿喵:)', '*星*', 'a(b', '[x']) {
        assert.equal(ctx.format({ type: 'comment', actorName, text: `${actorName} 评论了你的笔记：好看` }), '好看');
        assert.equal(ctx.format({ type: 'comment', actorName, text: `${actorName}回复了你: 谢谢` }), '谢谢');
        assert.equal(ctx.format({ type: 'comment', actorName, text: '别的内容' }), '别的内容');
    }
});

console.log(`\n${checks} 项数据安全检查通过`);
