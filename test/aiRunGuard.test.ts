import { KeyedRunCoordinator } from "../src/ai/runCoordinator";
import { VideoRunGuard } from "../src/content/aiRunGuard";

describe("VideoRunGuard", () => {
    test("ignores duplicate begin() for the same video while running (Scheme A)", () => {
        let current = "BV1same+1";
        const cancelled: string[] = [];
        const guard = new VideoRunGuard({
            getCurrentKey: () => current,
            onCancel: (key) => cancelled.push(key),
        });

        const first = guard.begin("BV1same+1");
        expect(first).not.toBeNull();
        expect(guard.isRunning("BV1same+1")).toBe(true);

        // Duplicate auto or manual trigger on the same active video is ignored
        expect(guard.begin("BV1same+1")).toBeNull();
        expect(cancelled).toEqual([]);
        expect(first!.isStale()).toBe(false);

        // Once finished, a new run can begin cleanly
        first!.finish();
        expect(guard.isRunning()).toBe(false);
        const second = guard.begin("BV1same+1");
        expect(second).not.toBeNull();
        expect(first!.isStale()).toBe(true);
        second!.finish();
    });

    test("cancels previous video run on switch or reset and marks lease stale", () => {
        let current = "BV1a+1";
        const cancelled: string[] = [];
        const guard = new VideoRunGuard({
            getCurrentKey: () => current,
            onCancel: (key) => cancelled.push(key),
        });

        const leaseA = guard.begin("BV1a+1")!;
        expect(leaseA.isStale()).toBe(false);

        current = "BV1b+2";
        const leaseB = guard.begin("BV1b+2")!;
        expect(cancelled).toEqual(["BV1a+1"]);
        expect(leaseA.isStale()).toBe(true);
        expect(leaseB.isStale()).toBe(false);

        guard.cancel();
        expect(cancelled).toEqual(["BV1a+1", "BV1b+2"]);
        expect(leaseB.isStale()).toBe(true);
        expect(guard.isRunning()).toBe(false);
    });

    test("allowPreempt supersedes active same-video run (e.g. config change)", () => {
        const cancelled: string[] = [];
        const guard = new VideoRunGuard({
            getCurrentKey: () => "BV1cfg+1",
            onCancel: (key) => cancelled.push(key),
        });

        const first = guard.begin("BV1cfg+1")!;
        const second = guard.begin("BV1cfg+1", { allowPreempt: true })!;
        expect(cancelled).toEqual(["BV1cfg+1"]);
        expect(first.isStale()).toBe(true);
        expect(second.isStale()).toBe(false);
        // Old finish() must not clear the new active lease
        first.finish();
        expect(guard.isRunning("BV1cfg+1")).toBe(true);
        second.finish();
        expect(guard.isRunning()).toBe(false);
    });
});

describe("KeyedRunCoordinator", () => {
    test("deduplicates concurrent calls, fans out progress, and supports cancelGroup", async () => {
        const coord = new KeyedRunCoordinator<string>();
        const events: number[] = [];
        let emit!: () => void;
        let finish!: (val: string) => void;
        let calls = 0;

        const runTask = (tabId: number) =>
            coord.execute({
                key: "k1",
                groupKey: "v1",
                tabId,
                run: (ctx) => {
                    calls += 1;
                    emit = () => ctx.emitProgress((id) => events.push(id));
                    return new Promise<string>((resolve) => {
                        finish = (v) => resolve(ctx.isCancelled() ? "cancelled" : v);
                    });
                },
            });

        const p1 = runTask(1);
        const p2 = runTask(2);
        expect(calls).toBe(1);
        emit();
        expect(events).toEqual([1, 2]);

        coord.cancelGroup("v1");
        emit();
        expect(events).toEqual([1, 2]);
        finish("ok");
        expect(await Promise.all([p1, p2])).toEqual(["cancelled", "cancelled"]);
    });

    test("cancelGroup also cancels ignoreCache runs without deduplicating them", async () => {
        const coord = new KeyedRunCoordinator<string>();
        const resolvers: Array<() => void> = [];
        let calls = 0;

        const p1 = coord.execute({
            key: "k1",
            groupKey: "v1",
            ignoreCache: true,
            run: (ctx) =>
                new Promise<string>((resolve) => {
                    calls += 1;
                    resolvers.push(() => resolve(ctx.isCancelled() ? "cancelled" : "ok"));
                }),
        });
        const p2 = coord.execute({
            key: "k1",
            groupKey: "v1",
            ignoreCache: true,
            run: (ctx) =>
                new Promise<string>((resolve) => {
                    calls += 1;
                    resolvers.push(() => resolve(ctx.isCancelled() ? "cancelled" : "ok"));
                }),
        });

        expect(calls).toBe(2);
        coord.cancelGroup("v1");
        resolvers.forEach((fn) => fn());
        expect(await Promise.all([p1, p2])).toEqual(["cancelled", "cancelled"]);
    });
});
