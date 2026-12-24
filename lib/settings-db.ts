// lib/settings-db.ts
// IndexedDB persistence for presets, world books, and regex configs.
// Same pattern as chat-db.ts: in-memory cache + async fire-and-forget writes.

import Dexie from "dexie";
import "./storage-health";
import type { PresetConfig, WorldBookConfig, RegexConfig } from "./settings-types";

// ── Database Schema ──────────────────────────────

class SettingsDatabase extends Dexie {
    presets!: Dexie.Table<PresetConfig, string>;
    worldBooks!: Dexie.Table<WorldBookConfig, string>;
    regexes!: Dexie.Table<RegexConfig, string>;

    constructor() {
        super("AiPhoneSettingsDB");
        this.version(1).stores({
            presets: "id",
            worldBooks: "id",
            regexes: "id",
        });
    }
}

const settingsDb = new SettingsDatabase();

// ── localStorage keys (for migration) ──

const LS_PRESETS_KEY = "ai_phone_presets_v1";
const LS_WORLDBOOKS_KEY = "ai_phone_worldbooks_v1";
const LS_REGEXES_KEY = "ai_phone_regexes_v1";
const LS_MIGRATED_FLAG = "ai_phone_settings_idb_migrated_v1";

// ── In-memory caches ──

let _presets: PresetConfig[] | null = null;
let _worldBooks: WorldBookConfig[] | null = null;
let _regexes: RegexConfig[] | null = null;
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _presetsWriteQueue: Promise<void> = Promise.resolve();

function safeParse<T>(raw: string | null): T[] {
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

// ── Hydration (must be called once at startup) ──

// 语义与 kv-db 对齐：成功才置 _hydrated，失败清掉在途 promise 允许下次重试。
// 失败也放行的话缓存是空的，「读取失败」和「本来就没有」分不清：loadPresets 会当成
// 没有预设、写入一份内置的，clear + bulkPut 把用户的预设全部盖掉（世界书、正则同理）。
export function hydrateSettingsDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = loadSettingsIntoCache().then(() => {
        _hydrated = true;
        _hydratePromise = null;
    }).catch(err => {
        // 不向上抛：失败状态通过 isSettingsHydrated() 暴露，入口（MainApp）负责拦住并提供重试。
        console.error("[SettingsDB] hydration failed, will retry on next call:", err);
        _hydratePromise = null;
        // Dexie 打开失败后不会自己重连，复位后下次才会重新打开。
        settingsDb.close({ disableAutoOpen: false });
    });
    return _hydratePromise;
}

async function loadSettingsIntoCache(): Promise<void> {
    const alreadyMigrated = window.localStorage.getItem(LS_MIGRATED_FLAG);

    if (!alreadyMigrated) {
        // Guard against a lost migration flag while IndexedDB still holds data.
        // The flag lives in volatile localStorage; the data lives in durable IDB and
        // can outlive the flag (e.g. clearing the "cache" data module). Re-migrating
        // from now-empty localStorage would shadow real data with empty caches and
        // the next write would wipe IDB — so reuse IDB data when it already exists.
        // 这一步读不出来就整体算失败：不能在不知道库里有没有数据时按「没有」往下走。
        const existingCount =
            (await settingsDb.presets.count()) +
            (await settingsDb.worldBooks.count()) +
            (await settingsDb.regexes.count());
        if (existingCount > 0) {
            const [presets, worldBooks, regexes] = await Promise.all([
                settingsDb.presets.toArray(),
                settingsDb.worldBooks.toArray(),
                settingsDb.regexes.toArray(),
            ]);
            window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
            _presets = presets;
            _worldBooks = worldBooks;
            _regexes = regexes;
            console.log(`[SettingsDB] Migration flag missing but IndexedDB has data; reusing it: ${presets.length} presets, ${worldBooks.length} worldBooks, ${regexes.length} regexes`);
            return;
        }

        // Migrate from localStorage → IndexedDB
        try {
            const lsPresets: PresetConfig[] = safeParse(window.localStorage.getItem(LS_PRESETS_KEY));
            const lsWorldBooks: WorldBookConfig[] = safeParse(window.localStorage.getItem(LS_WORLDBOOKS_KEY));
            const lsRegexes: RegexConfig[] = safeParse(window.localStorage.getItem(LS_REGEXES_KEY));

            if (lsPresets.length > 0) await settingsDb.presets.bulkPut(lsPresets);
            if (lsWorldBooks.length > 0) await settingsDb.worldBooks.bulkPut(lsWorldBooks);
            if (lsRegexes.length > 0) await settingsDb.regexes.bulkPut(lsRegexes);

            window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
            window.localStorage.removeItem(LS_PRESETS_KEY);
            window.localStorage.removeItem(LS_WORLDBOOKS_KEY);
            window.localStorage.removeItem(LS_REGEXES_KEY);

            console.log(`[SettingsDB] Migrated: ${lsPresets.length} presets, ${lsWorldBooks.length} worldBooks, ${lsRegexes.length} regexes`);

            _presets = lsPresets;
            _worldBooks = lsWorldBooks;
            _regexes = lsRegexes;
        } catch (err) {
            console.error("[SettingsDB] Migration failed, falling back to localStorage:", err);
            _presets = safeParse(window.localStorage.getItem(LS_PRESETS_KEY));
            _worldBooks = safeParse(window.localStorage.getItem(LS_WORLDBOOKS_KEY));
            _regexes = safeParse(window.localStorage.getItem(LS_REGEXES_KEY));
        }
        return;
    }

    // Already migrated: load from IndexedDB
    const [presets, worldBooks, regexes] = await Promise.all([
        settingsDb.presets.toArray(),
        settingsDb.worldBooks.toArray(),
        settingsDb.regexes.toArray(),
    ]);
    _presets = presets;
    _worldBooks = worldBooks;
    _regexes = regexes;
    console.log(`[SettingsDB] Loaded: ${presets.length} presets, ${worldBooks.length} worldBooks, ${regexes.length} regexes`);
}

export function isSettingsHydrated(): boolean {
    return _hydrated;
}

// ── Sync reads from cache ──

export function readPresetsCache(): PresetConfig[] {
    return _presets ?? [];
}

export function readWorldBooksCache(): WorldBookConfig[] {
    return _worldBooks ?? [];
}

export function readRegexesCache(): RegexConfig[] {
    return _regexes ?? [];
}

// ── Writes: update cache + async persist ──

// clear + bulkPut are wrapped in a single transaction so a crash/close between
// them can never leave the store emptied. (Matches dbReplaceContacts in chat-db.)
function persistPresetsSnapshot(presets: PresetConfig[]): Promise<void> {
    return settingsDb.transaction("rw", settingsDb.presets, async () => {
        await settingsDb.presets.clear();
        await settingsDb.presets.bulkPut(presets);
    });
}

function enqueuePresetsPersist(presets: PresetConfig[], warnInQueue: boolean): Promise<void> {
    const task = _presetsWriteQueue.then(() => persistPresetsSnapshot(presets));
    _presetsWriteQueue = task.catch(err => {
        if (warnInQueue) console.warn("[SettingsDB] save presets failed:", err);
    });
    return task;
}

export function writePresetsCache(presets: PresetConfig[]): void {
    _presets = presets;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writePresetsCache before hydration; using additive write to avoid replacing existing presets.");
        settingsDb.presets.bulkPut(presets).catch(err => console.warn("[SettingsDB] additive save presets failed:", err));
        return;
    }
    void enqueuePresetsPersist(presets, true);
}

export async function writePresetsCacheAsync(presets: PresetConfig[]): Promise<void> {
    _presets = presets;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writePresetsCacheAsync before hydration; using additive write to avoid replacing existing presets.");
        await settingsDb.presets.bulkPut(presets);
        return;
    }
    try {
        await enqueuePresetsPersist(presets, false);
    } catch (err) {
        console.warn("[SettingsDB] save presets failed:", err);
        throw err;
    }
}

export function writeWorldBooksCache(books: WorldBookConfig[]): void {
    _worldBooks = books;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writeWorldBooksCache before hydration; using additive write to avoid replacing existing worldBooks.");
        settingsDb.worldBooks.bulkPut(books).catch(err => console.warn("[SettingsDB] additive save worldBooks failed:", err));
        return;
    }
    settingsDb.transaction("rw", settingsDb.worldBooks, async () => {
        await settingsDb.worldBooks.clear();
        await settingsDb.worldBooks.bulkPut(books);
    }).catch(err => console.warn("[SettingsDB] save worldBooks failed:", err));
}

export function writeRegexesCache(regexes: RegexConfig[]): void {
    _regexes = regexes;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[SettingsDB] writeRegexesCache before hydration; using additive write to avoid replacing existing regexes.");
        settingsDb.regexes.bulkPut(regexes).catch(err => console.warn("[SettingsDB] additive save regexes failed:", err));
        return;
    }
    settingsDb.transaction("rw", settingsDb.regexes, async () => {
        await settingsDb.regexes.clear();
        await settingsDb.regexes.bulkPut(regexes);
    }).catch(err => console.warn("[SettingsDB] save regexes failed:", err));
}
