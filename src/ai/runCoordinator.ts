export interface RunContext {
    readonly isCancelled: () => boolean;
    readonly isGenerationCurrent: () => boolean;
    readonly isCacheEpochCurrent: () => boolean;
    readonly emitProgress: (notify: (tabId: number) => void) => void;
}

interface ActiveRun<TResult> {
    readonly groupKey?: string;
    readonly tabRefCounts: Map<number, number>;
    readonly promise: Promise<TResult>;
    cancelled: boolean;
}

/**
 * Shared background run coordinator providing:
 * - In-flight deduplication by cache key (when `ignoreCache` is false)
 * - Generation & cache-epoch guards to prevent stale cache writes after clears/invalidation
 * - Reference-counted tab subscriptions for live progress fan-out
 * - Targeted per-group cancellation (e.g. cancelling a single video on Douyin/Bilibili switch)
 */
export class KeyedRunCoordinator<TResult> {
    private readonly inFlight = new Map<string, ActiveRun<TResult>>();
    private readonly activeRuns = new Set<ActiveRun<TResult>>();
    private generation = 0;
    private cacheEpoch = 0;

    async execute(params: {
        key: string;
        groupKey?: string;
        ignoreCache?: boolean;
        tabId?: number;
        run: (ctx: RunContext) => Promise<TResult>;
    }): Promise<TResult> {
        if (!params.ignoreCache) {
            const existing = this.inFlight.get(params.key);
            if (existing && !existing.cancelled) {
                return this.awaitRun(existing, params.tabId);
            }
        }

        const runGeneration = this.generation;
        const runCacheEpoch = this.cacheEpoch;
        const tabRefCounts = new Map<number, number>();

        const active: ActiveRun<TResult> = {
            groupKey: params.groupKey,
            tabRefCounts,
            cancelled: false,
            promise: Promise.resolve(undefined as unknown as TResult),
        };

        const ctx: RunContext = {
            isCancelled: () => active.cancelled || runGeneration !== this.generation,
            isGenerationCurrent: () => runGeneration === this.generation,
            isCacheEpochCurrent: () => runCacheEpoch === this.cacheEpoch,
            emitProgress: (notify) => {
                if (active.cancelled || runGeneration !== this.generation) return;
                for (const tabId of tabRefCounts.keys()) {
                    try {
                        notify(tabId);
                    } catch {
                        // Ignore tab messaging errors if tab closed or navigated away.
                    }
                }
            },
        };

        const promise = params.run(ctx);
        (active as { promise: Promise<TResult> }).promise = promise;

        // Track every active run for group cancellation / invalidation, while only
        // deduplicating non-`ignoreCache` runs by cache key.
        this.activeRuns.add(active);
        if (!params.ignoreCache) {
            this.inFlight.set(params.key, active);
        }

        try {
            return await this.awaitRun(active, params.tabId);
        } finally {
            this.activeRuns.delete(active);
            if (this.inFlight.get(params.key) === active) {
                this.inFlight.delete(params.key);
            }
        }
    }

    cancelGroup(groupKey: string, tabId?: number): void {
        if (!groupKey) return;
        for (const run of this.activeRuns) {
            if (run.groupKey !== groupKey) continue;
            if (typeof tabId === "number") {
                run.tabRefCounts.delete(tabId);
                // Keep shared runs alive while other tabs are still subscribed.
                if (run.tabRefCounts.size > 0) continue;
            }
            run.cancelled = true;
            this.activeRuns.delete(run);
            for (const [key, active] of this.inFlight.entries()) {
                if (active === run) {
                    this.inFlight.delete(key);
                }
            }
        }
    }

    advanceCacheEpoch(): void {
        this.cacheEpoch += 1;
        this.inFlight.clear();
    }

    invalidateAll(): void {
        this.generation += 1;
        this.cacheEpoch += 1;
        for (const run of this.activeRuns) {
            run.cancelled = true;
        }
        this.activeRuns.clear();
        this.inFlight.clear();
    }

    private async awaitRun(run: ActiveRun<TResult>, tabId: number | undefined): Promise<TResult> {
        if (typeof tabId === "number") {
            run.tabRefCounts.set(tabId, (run.tabRefCounts.get(tabId) ?? 0) + 1);
        }
        try {
            return await run.promise;
        } finally {
            if (typeof tabId === "number") {
                const count = run.tabRefCounts.get(tabId);
                if (count === undefined || count <= 1) {
                    run.tabRefCounts.delete(tabId);
                } else {
                    run.tabRefCounts.set(tabId, count - 1);
                }
            }
        }
    }
}
