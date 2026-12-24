// 登录自动续期：真实的 /api/auth/me 接一个内存里的假 Supabase，跑续期、过期、退出、停用和写库失败。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mock } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400e3;
Object.assign(process.env, { SUPABASE_URL: 'http://db.test', SUPABASE_SECRET_KEY: 'sb_secret_test', ACCOUNT_GATE_SECRET: 'gate-secret-for-tests-only-0123456789', NODE_ENV: 'production' });
delete process.env.NEXT_PUBLIC_SELF_HOSTED_MODE;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

// after() 只能在 Next 的请求里用，这里换成记下来、由测试决定什么时候跑
const afterTasks = globalThis.__afterTasks = [];
const nextServer = pathToFileURL(createRequire(path.join(ROOT, 'package.json')).resolve('next/server')).href;
const find = base => [base, `${base}.ts`, `${base}.tsx`].find(file => fs.existsSync(file) && fs.statSync(file).isFile());
registerHooks({
    resolve(specifier, context, next) {
        if (specifier === 'next/server') return { url: 'stub:next-server', shortCircuit: true };
        const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : '';
        if (parent.includes('node_modules')) return next(specifier, context);
        const file = specifier.startsWith('@/') ? find(path.join(ROOT, specifier.slice(2)))
            : specifier.startsWith('.') && parent ? find(path.resolve(path.dirname(parent), specifier)) : undefined;
        return file ? { url: pathToFileURL(file).href, shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
        if (url === 'stub:next-server') return { format: 'module', shortCircuit: true, source: `import server from ${JSON.stringify(nextServer)}; export const NextResponse = server.NextResponse; export const after = task => globalThis.__afterTasks.push(task);` };
        if (url.startsWith('file:') && /\.tsx?$/.test(url) && !url.includes('node_modules')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8')) };
        return next(url, context);
    },
});

// 只认本次用到的 PostgREST 写法：eq / gt / lt 过滤，同一列多个条件取交集
const db = { app_users: [], app_sessions: [] };
let writes = 0, failWrites = false;
const matches = (row, params) => [...params].every(([key, raw]) => {
    if (key === 'select' || key === 'limit') return true;
    const [, op, value] = raw.match(/^(eq|gt|lt)\.(.*)$/s);
    if (op === 'eq') return row[key] === value;
    return op === 'gt' ? Date.parse(row[key]) > Date.parse(value) : Date.parse(row[key]) < Date.parse(value);
});
globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const table = url.pathname.replace('/rest/v1/', '');
    const json = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
    if (table.startsWith('rpc/')) return json({ message: 'Could not find the function app_get_current_account' }, 404);
    const rows = db[table].filter(row => matches(row, url.searchParams));
    if (init.method !== 'PATCH') return json(rows);
    const patch = JSON.parse(init.body);
    if ('expires_at' in patch) {
        if (failWrites) return json({ message: 'boom' }, 500);
        writes += rows.length;
    }
    rows.forEach(row => Object.assign(row, patch));
    return json(null, 204);
};

mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T00:00:00Z') });
const { GET } = await import(pathToFileURL(path.join(ROOT, 'app/api/auth/me/route.ts')).href);
const { verifyAccountGateCookieValue } = await import(pathToFileURL(path.join(ROOT, 'lib/account-gate-cookie.ts')).href);
const { renewSession } = await import(pathToFileURL(path.join(ROOT, 'lib/server/account-auth.ts')).href);

const TOKEN = 'aps_test';
const reset = (daysLeft, status = 'active') => {
    afterTasks.length = 0; writes = 0; failWrites = false;
    db.app_users = [{ id: 'u1', username: 'demo', display_name: 'demo', status }];
    db.app_sessions = [{ token_hash: crypto.createHash('sha256').update(TOKEN).digest('hex'), user_id: 'u1', expires_at: new Date(Date.now() + daysLeft * DAY).toISOString(), last_seen_at: new Date().toISOString() }];
};
const daysLeft = () => (Date.parse(db.app_sessions[0].expires_at) - Date.now()) / DAY;
const open = async ({ runAfter = true } = {}) => {
    const response = await GET(new Request('http://x/api/auth/me', { headers: { cookie: `ai_phone_account_session=${TOKEN}` } }));
    if (runAfter) for (const task of afterTasks.splice(0)) await task();
    const cookies = Object.fromEntries(response.headers.getSetCookie().map(line => [line.split('=')[0], line]));
    return { status: response.status, body: await response.json(), session: cookies.ai_phone_account_session, gate: cookies.ai_phone_account_gate };
};
let checks = 0;
const test = async (name, fn) => { await fn(); checks++; console.log(`PASS ${name}`); };

await test('打开一次就续满 30 天，浏览器里的两个凭证一起延长', async () => {
    reset(10);
    const result = await open();
    assert.equal(result.body.account.username, 'demo');
    assert.equal(Math.round(daysLeft()), 30);
    assert.match(result.session, new RegExp(`^ai_phone_account_session=${TOKEN};`));
    for (const cookie of [result.session, result.gate]) {
        assert.match(cookie, /Max-Age=2592000/i);
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /Secure/i);
        assert.match(cookie, /SameSite=lax/i);
    }
    assert.ok(await verifyAccountGateCookieValue(decodeURIComponent(result.gate.split(';')[0].split('=').slice(1).join('=')), TOKEN));
});
await test('同一天反复打开只写一次库', async () => {
    reset(10);
    for (let i = 0; i < 5; i++) await open();
    assert.equal(writes, 1);
});
await test('续期在响应之后才写，不拖慢打开', async () => {
    reset(10);
    await open({ runAfter: false });
    assert.equal(writes, 0);
    assert.equal(afterTasks.length, 1);
});
await test('过期的登录不会被救活', async () => {
    reset(-1);
    const result = await open();
    await renewSession(TOKEN);
    assert.equal(result.body.account, null);
    assert.equal(result.session, undefined);
    assert.match(result.gate, /Max-Age=0/i);
    assert.equal(writes, 0);
});
await test('退出登录后不会因为续期又登回去', async () => {
    reset(10);
    await open({ runAfter: false });
    db.app_sessions = [];
    for (const task of afterTasks.splice(0)) await task();
    assert.equal(db.app_sessions.length, 0);
    assert.equal((await open()).body.account, null);
});
await test('停用的账号不续期', async () => {
    reset(10, 'disabled');
    assert.equal((await open()).body.account, null);
    assert.equal(writes, 0);
});
await test('写库失败不影响这次使用，下次打开补上', async () => {
    reset(10);
    failWrites = true;
    const warn = console.warn; console.warn = () => {};
    const result = await open();
    console.warn = warn;
    assert.equal(result.status, 200);
    assert.equal(result.body.account.username, 'demo');
    failWrites = false;
    await open();
    assert.equal(Math.round(daysLeft()), 30);
});
await test('每 20 天开一次，一年都不掉；隔 31 天没开才需要重新登录', async () => {
    reset(30);
    for (let day = 0; day < 365; day += 20) { mock.timers.tick(20 * DAY); assert.ok((await open()).body.account, `第 ${day + 20} 天掉了登录`); }
    mock.timers.tick(31 * DAY);
    assert.equal((await open()).body.account, null);
});
console.log(`Passed ${checks} account session checks.`);
