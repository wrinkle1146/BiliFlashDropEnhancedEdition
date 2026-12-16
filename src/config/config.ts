import { isFirefox } from "../utils/";
import { SERVER_ROUTER_STORAGE_KEY } from "./serverConfig";
import { logLocalStorageError } from "../utils/storage";
import { decodeShardedValue, encodeShardedValue, isShardManifest, parseShardKey, shardKey, storedShardCount } from "./shardedStorage";

export interface SyncStorage {}

export interface LocalStorage {
    navigationApiAvailable: boolean;
}

interface StorageObjects<T, U> {
    sync: T;
    local: U;
}

export type StorageChangesObject = { [key: string]: chrome.storage.StorageChange };

/** Local storage key holding the most recent failed chrome.storage.sync write. */
export const SYNC_STORAGE_ERROR_KEY = "syncStorageError";

export interface SyncStorageError {
    /** Milliseconds since epoch. */
    time: number;
    /** Logical setting keys included in the failed write. */
    keys: string[];
    message: string;
}

export type Keybind = {
    key: string | null;
    code?: string | null;
    ctrl?: boolean | null;
    alt?: boolean | null;
    shift?: boolean | null;
};

export class ProtoConfig<T extends SyncStorage, U extends LocalStorage> {
    configLocalListeners: Array<(changes: StorageChangesObject) => unknown> = [];
    configSyncListeners: Array<(changes: StorageChangesObject) => unknown> = [];
    syncDefaults: T;
    localDefaults: U;
    cachedSyncConfig: T | null = null;
    cachedLocalStorage: U | null = null;
    config: T | null = null;
    local: U | null = null;
    readonly ready: Promise<void>;
    inDeArrow = false;
    /** Keys whose values may exceed the per-item sync quota and are stored in chunks. */
    readonly shardedSyncKeys: ReadonlySet<string>;
    /** Raw storage items (manifests and chunks) of the sharded keys. */
    private rawShards: Record<string, unknown> = {};
    private hasSyncError = false;

    constructor(
        syncDefaults: T,
        localDefaults: U,
        migrateOldSyncFormats: (config: T, initialSyncKeys: ReadonlySet<string>) => void,
        inDeArrow = false,
        shardedSyncKeys: readonly string[] = []
    ) {
        this.syncDefaults = syncDefaults;
        this.localDefaults = localDefaults;
        this.inDeArrow = inDeArrow;
        this.shardedSyncKeys = new Set(shardedSyncKeys);

        this.ready = this.setupConfig(migrateOldSyncFormats).then((result) => {
            this.config = result?.sync;
            this.local = result?.local;
        });
    }

    configProxy(): StorageObjects<T, U> {
        const pendingSync = new Map<string, { value: unknown }>();
        const writeSync = (items: Map<string, { value: unknown }>) => {
            this.writeSyncValues(
                Object.fromEntries([...items].map(([key, entry]) => [key, this.serializeSyncValue(key, entry.value)])),
                () => {
                    for (const [key, entry] of items) {
                        if (pendingSync.get(key) === entry) pendingSync.delete(key);
                    }
                }
            );
        };
        chrome.storage.onChanged.addListener((rawChanges: { [key: string]: chrome.storage.StorageChange }, areaName) => {
            if (areaName === "sync") {
                const changes = this.foldShardChanges(rawChanges);
                const currentChanges: StorageChangesObject = {};
                for (const key in changes) {
                    const pending = pendingSync.get(key);
                    const newValue = this.normalizeSyncValue(key, changes[key].newValue);
                    // An older write may finish while a newer local edit is queued or in flight.
                    if (pending && JSON.stringify(pending.value) !== JSON.stringify(newValue)) continue;
                    this.cachedSyncConfig![key] = newValue;
                    currentChanges[key] = { ...changes[key], newValue };
                }

                if (Object.keys(currentChanges).length) for (const callback of this.configSyncListeners) {
                    callback(currentChanges);
                }
            } else if (areaName === "local") {
                const changes = rawChanges;
                for (const key in changes) {
                    // skip bsb_cache
                    if (key.startsWith("bsb_cache") || key === SERVER_ROUTER_STORAGE_KEY) {
                        continue;
                    }
                    this.cachedLocalStorage![key] = changes[key].newValue;
                }

                for (const callback of this.configLocalListeners) {
                    callback(changes);
                }
            }
        });

        let lastSet = 0;
        const nextToUpdate = new Map<string, { value: unknown }>();
        let activeTimeout: NodeJS.Timeout | null = null;

        const self = this;
        const syncHandler: ProxyHandler<SyncStorage> = {
            set<K extends keyof SyncStorage>(obj: SyncStorage, prop: K, value: SyncStorage[K]) {
                value = self.normalizeSyncValue(prop, value) as SyncStorage[K];
                self.cachedSyncConfig![prop] = value;
                const entry = { value };
                pendingSync.set(prop, entry);

                if (Date.now() - lastSet < 100) {
                    nextToUpdate.set(prop, entry);
                    if (!activeTimeout) {
                        const delayUpdate = () => {
                            const items = new Map(nextToUpdate);
                            nextToUpdate.clear();
                            if (items.size) writeSync(items);

                            activeTimeout = null;
                        };

                        activeTimeout = setTimeout(delayUpdate, 20);
                    }

                    return true;
                }

                nextToUpdate.delete(prop);
                writeSync(new Map([[prop, entry]]));

                lastSet = Date.now();

                return true;
            },

            get<K extends keyof SyncStorage>(obj: SyncStorage, prop: K): SyncStorage[K] {
                const data = self.cachedSyncConfig![prop];

                return obj[prop] || data;
            },

            deleteProperty(obj: SyncStorage, prop: keyof SyncStorage) {
                nextToUpdate.delete(prop);
                pendingSync.delete(prop);
                const chunks = self.shardedSyncKeys.has(prop)
                    ? Array.from({ length: storedShardCount(prop, self.rawShards) }, (_, index) => shardKey(prop, index))
                    : [];
                void chrome.storage.sync.remove(chunks.length ? [<string>prop, ...chunks] : <string>prop);

                return true;
            },
        };

        const localHandler: ProxyHandler<LocalStorage> = {
            set<K extends keyof LocalStorage>(obj: LocalStorage, prop: K, value: LocalStorage[K]) {
                self.cachedLocalStorage![prop] = value;

                self.writeLocal(prop, value, ["unsubmittedSegments", "customSkipSound"].includes(prop));

                return true;
            },

            get<K extends keyof LocalStorage>(obj: LocalStorage, prop: K): LocalStorage[K] {
                const data = self.cachedLocalStorage![prop];

                return obj[prop] || data;
            },

            deleteProperty(obj: LocalStorage, prop: keyof LocalStorage) {
                chrome.storage.local.remove(<string>prop, () => {
                    const error = chrome.runtime.lastError;
                    if (error) logLocalStorageError("remove", prop, error);
                });

                return true;
            },
        };

        return {
            sync: new Proxy<T>({ handler: syncHandler } as unknown as T, syncHandler),
            local: new Proxy<U>({ handler: localHandler } as unknown as U, localHandler),
        };
    }

    forceSyncUpdate(prop: string): void {
        this.config![prop] = this.cachedSyncConfig![prop];
    }

    /** 子类可在写入和同步事件的入口兼容历史配置格式。 */
    protected normalizeSyncValue(_key: string, value: unknown): unknown {
        return value;
    }

    /** 存储格式与提供给业务代码的格式可以不同。 */
    protected serializeSyncValue(_key: string, value: unknown): unknown {
        return value;
    }

    syncStorageValues(values: Partial<T>): Record<string, unknown> {
        return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, this.serializeSyncValue(key, value)]));
    }

    /**
     * Write already-serialized values, splitting oversized sharded keys into
     * chunks. Failures are logged and recorded under SYNC_STORAGE_ERROR_KEY.
     */
    protected writeSyncValues(values: Record<string, unknown>, done?: () => void): void {
        const items: Record<string, unknown> = {};
        const remove: string[] = [];
        for (const [key, value] of Object.entries(values)) {
            if (!this.shardedSyncKeys.has(key)) {
                items[key] = value;
                continue;
            }
            const encoded = encodeShardedValue(key, value, storedShardCount(key, this.rawShards));
            Object.assign(items, encoded.items);
            remove.push(...encoded.remove);
        }

        chrome.storage.sync.set(items, () => {
            const error = chrome.runtime.lastError;
            if (error) {
                console.error("Could not save settings:", error.message);
                this.recordSyncError(Object.keys(values), error.message);
                // Our view of the stored chunks may be wrong now; reload it.
                this.reloadShards();
            } else {
                this.applyRawShards(items);
                if (remove.length) {
                    for (const key of remove) delete this.rawShards[key];
                    void chrome.storage.sync.remove(remove);
                }
                this.clearSyncError();
            }
            done?.();
        });
    }

    private applyRawShards(items: Record<string, unknown>): void {
        for (const [key, value] of Object.entries(items)) {
            if (!this.shardedSyncKeys.has(key) && !parseShardKey(key, this.shardedSyncKeys)) continue;
            if (value === undefined) delete this.rawShards[key];
            else this.rawShards[key] = value;
        }
    }

    private reloadShards(): void {
        if (!this.shardedSyncKeys.size) return;
        chrome.storage.sync.get(null, (items) => {
            if (!items || chrome.runtime.lastError) return;
            this.rawShards = {};
            this.applyRawShards(items);
        });
    }

    /**
     * Replace sharded storage items in a full sync snapshot with their logical
     * values. Keys whose chunks are incomplete are dropped so defaults apply.
     */
    private foldShardSnapshot(items: Record<string, unknown>): Record<string, unknown> {
        if (!this.shardedSyncKeys.size) return items;
        this.rawShards = {};
        this.applyRawShards(items);
        const result = { ...items };
        for (const key of Object.keys(result)) {
            if (parseShardKey(key, this.shardedSyncKeys)) delete result[key];
        }
        for (const key of this.shardedSyncKeys) {
            if (!(key in result)) continue;
            const decoded = decodeShardedValue(key, this.rawShards);
            if (decoded.complete) result[key] = decoded.value;
            else delete result[key];
        }
        return result;
    }

    /**
     * Turn raw chunk/manifest changes into logical changes. A sharded key is
     * reported once all of its chunks have arrived and its value changed.
     */
    private foldShardChanges(changes: StorageChangesObject): StorageChangesObject {
        if (!this.shardedSyncKeys.size) return changes;
        const result: StorageChangesObject = {};
        const touched = new Set<string>();
        for (const key in changes) {
            const shard = parseShardKey(key, this.shardedSyncKeys);
            if (!shard && !this.shardedSyncKeys.has(key)) {
                result[key] = changes[key];
                continue;
            }
            this.applyRawShards({ [key]: changes[key].newValue });
            touched.add(shard ? shard.key : key);
        }
        for (const key of touched) {
            // Chunks without a manifest are either early arrivals or leftovers being removed.
            if (!(key in changes) && !isShardManifest(this.rawShards[key])) continue;
            const decoded = decodeShardedValue(key, this.rawShards);
            if (!decoded.complete) continue;
            const oldValue = this.cachedSyncConfig?.[key];
            if (!(key in changes) && JSON.stringify(this.serializeSyncValue(key, oldValue)) === JSON.stringify(decoded.value)) continue;
            result[key] = { oldValue, newValue: decoded.value };
        }
        return result;
    }

    private recordSyncError(keys: string[], message: string): void {
        this.hasSyncError = true;
        const error: SyncStorageError = { time: Date.now(), keys, message };
        chrome.storage.local.set({ [SYNC_STORAGE_ERROR_KEY]: error }, () => void chrome.runtime.lastError);
    }

    private clearSyncError(): void {
        if (!this.hasSyncError) return;
        this.hasSyncError = false;
        chrome.storage.local.remove(SYNC_STORAGE_ERROR_KEY, () => void chrome.runtime.lastError);
    }

    forceLocalUpdate(prop: string): void {
        const value = this.cachedLocalStorage![prop];
        // These records are best-effort bookkeeping and should not interrupt browsing.
        this.writeLocal(prop, value, prop !== "navigationApiAvailable" && prop !== "downvotedSegments");
    }

    private writeLocal(prop: string, value: unknown, notify: boolean): void {
        chrome.storage.local.set({ [prop]: value }, () => {
            const error = chrome.runtime.lastError;
            if (!error) return;

            logLocalStorageError("set", prop, error);
            if (notify) alert(`${chrome.i18n.getMessage("storageWriteFailed")}\n\n${error.message}`);
        });
    }

    async fetchConfig(): Promise<void> {
        await Promise.all([
            new Promise<void>((resolve) => {
                chrome.storage.sync.get(null, (items) => {
                    this.cachedSyncConfig = <T>(<unknown>(items ? this.foldShardSnapshot(items) : items));

                    if (this.cachedSyncConfig === undefined) {
                        this.cachedSyncConfig = {} as T;

                        if (this.inDeArrow || window.location.href.includes("options.html")) {
                            alert(
                                `${chrome.i18n.getMessage("syncDisabledWarning")}${
                                    this.inDeArrow ? `\n\n${chrome.i18n.getMessage("syncDisabledWarningDeArrow")}` : ``
                                }${
                                    isFirefox() ? `\n\n${chrome.i18n.getMessage("syncDisabledFirefoxSuggestions")}` : ``
                                }`
                            );
                        }
                    }

                    resolve();
                });
            }),
            new Promise<void>((resolve) => {
                chrome.storage.local.get(null, (items) => {
                    const error = chrome.runtime.lastError;
                    if (error) logLocalStorageError("get", "*", error);
                    this.cachedLocalStorage = <U>(<unknown>(items ?? {}));
                    this.hasSyncError = Boolean(items?.[SYNC_STORAGE_ERROR_KEY]);
                    resolve();
                });
            }),
        ]);
    }

    async setupConfig(
        migrateOldSyncFormats: (config: T, initialSyncKeys: ReadonlySet<string>) => void
    ): Promise<StorageObjects<T, U>> {
        if (typeof chrome === "undefined") return null as unknown as StorageObjects<T, U>;

        await this.fetchConfig();
        const initialSyncKeys = new Set(Object.keys(this.cachedSyncConfig ?? {}));
        this.addDefaults();
        const result = this.configProxy();
        for (const key of Object.keys(this.cachedSyncConfig!)) {
            const stored = this.cachedSyncConfig![key];
            const normalized = this.normalizeSyncValue(key, stored);
            if (normalized === stored) continue;
            this.cachedSyncConfig![key] = normalized;
            if (initialSyncKeys.has(key) && JSON.stringify(this.serializeSyncValue(key, normalized)) !== JSON.stringify(stored)) {
                result.sync[key] = normalized;
            }
        }
        migrateOldSyncFormats(result.sync, initialSyncKeys);

        return result;
    }

    // Add defaults
    addDefaults() {
        for (const key in this.syncDefaults) {
            if (!Object.prototype.hasOwnProperty.call(this.cachedSyncConfig, key)) {
                this.cachedSyncConfig![key] = this.syncDefaults[key];
            }
        }

        for (const key in this.localDefaults) {
            if (!Object.prototype.hasOwnProperty.call(this.cachedLocalStorage, key)) {
                this.cachedLocalStorage![key] = this.localDefaults[key];
            }
        }
    }

    isReady(): boolean {
        return this.config !== null;
    }
}

export function keybindEquals(first: Keybind, second: Keybind): boolean {
    if (
        first == null ||
        second == null ||
        Boolean(first.alt) != Boolean(second.alt) ||
        Boolean(first.ctrl) != Boolean(second.ctrl) ||
        Boolean(first.shift) != Boolean(second.shift) ||
        (first.key == null && first.code == null) ||
        (second.key == null && second.code == null)
    )
        return false;
    if (first.code != null && second.code != null) return first.code === second.code;
    if (first.key != null && second.key != null) return first.key.toUpperCase() === second.key.toUpperCase();
    return false;
}

export function formatKey(key: string): string {
    if (key == null) return "";
    else if (key == " ") return "Space";
    else if (key.length == 1) return key.toUpperCase();
    else return key;
}

export function keybindToString(keybind: Keybind): string {
    if (keybind == null || keybind.key == null) return "";

    let ret = "";
    if (keybind.ctrl) ret += "Ctrl + ";
    if (keybind.alt) ret += "Alt + ";
    if (keybind.shift) ret += "Shift + ";

    return (ret += formatKey(keybind.key));
}
