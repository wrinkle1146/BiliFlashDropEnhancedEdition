import assert from "node:assert/strict";
import test from "node:test";
import { createUpdatePayload, getUpdateEndpoint, isStableVersion, publishUpdate, validateReleaseVersion } from "./publish-extension-update.mjs";

const key = "test-publishing-key-not-a-secret-1234567890";
const version = "1.10.0";
const release = {
    tagName: version,
    url: `https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/${version}`,
    isDraft: false,
    isPrerelease: false,
};
const payload = createUpdatePayload(version, version, release);
const record = { ...payload, publishedAt: "2026-12-05T00:00:00.000Z" };
const options = { serverUrl: "https://updates.example.test", key, payload };
const noWait = async () => {};

test("accepts numeric manifest versions and matching tags, including v prefix", () => {
    for (const value of ["1", "0.19", "1.10.0", "1.2.3.65535"]) assert.equal(isStableVersion(value), true);
    for (const value of ["01.2", "1.2.3-beta", "1.65536", "1.2.3.4.5", "1.2\n", "1.2\r", "", null]) assert.equal(isStableVersion(value), false);
    assert.equal(validateReleaseVersion(version, `v${version}`), true);
    assert.throws(() => validateReleaseVersion("0.18.0", "0.19.0"), /does not match/);
    assert.throws(() => validateReleaseVersion(version, ""), /RELEASE_TAG/);
});

test("publishes only a matching public stable release from the trusted repository", () => {
    assert.deepEqual(payload, { channel: "stable", version, releaseUrl: release.url });
    assert.equal(createUpdatePayload(version, version, { ...release, isDraft: true }), null);
    assert.equal(createUpdatePayload(version, version, { ...release, isPrerelease: true }), null);
    assert.equal(createUpdatePayload(version, "1.10.0-beta", { ...release, tagName: "1.10.0-beta" }), null);
    assert.throws(() => createUpdatePayload(version, version, { ...release, tagName: "1.9.0" }), /metadata/);
    assert.throws(() => createUpdatePayload(version, version, { ...release, url: "https://untrusted.example.test/" }), /URL/);
    assert.deepEqual(createUpdatePayload(version, `v${version}`, {
        ...release, tagName: `v${version}`, url: `${release.url.replace(version, `v${version}`)}`,
    }), { ...payload, releaseUrl: release.url.replace(version, `v${version}`) });
});

test("requires an HTTPS server and keeps optional deployment base paths", () => {
    assert.equal(getUpdateEndpoint("https://updates.example.test/"), "https://updates.example.test/api/update");
    assert.equal(getUpdateEndpoint("https://updates.example.test/extension/"), "https://updates.example.test/extension/api/update");
    for (const value of [undefined, "http://updates.example.test", "https://example.test\n", "https://exam\nple.test", "https://user:pass@example.test", "https://example.test/?token=x", "https://example.test/#fragment"]) {
        assert.throws(() => getUpdateEndpoint(value), /UPDATE_SERVER_URL/);
    }
});

test("sends a dedicated Bearer credential and never follows redirects", async () => {
    let requests = 0;
    const result = await publishUpdate(options, { fetchImpl: async (url, init) => {
        requests++;
        assert.equal(url, "https://updates.example.test/api/update");
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, `Bearer ${key}`);
        assert.equal(init.redirect, "error");
        assert.deepEqual(JSON.parse(init.body), payload);
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json(record);
    } });
    assert.equal(requests, 1);
    assert.deepEqual(result, record);
});

test("missing or weak publishing credentials fail before making a request", async () => {
    for (const value of [undefined, "short", `${key}\n`]) {
        await assert.rejects(publishUpdate({ ...options, key: value }, {
            fetchImpl: async () => assert.fail("must not send an unauthenticated request"),
        }), /UPDATE_PUBLISH_KEY/);
    }
});

test("transient failures retry the same version, allowing server-side idempotency", async () => {
    const bodies = [];
    const result = await publishUpdate(options, { sleep: noWait, fetchImpl: async (_url, init) => {
        bodies.push(init.body);
        if (bodies.length === 1) throw new Error("connection interrupted");
        if (bodies.length === 2) return new Response("unavailable", { status: 503 });
        return Response.json(record);
    } });
    assert.deepEqual(result, record);
    assert.equal(bodies.length, 3);
    assert.ok(bodies.every(body => body === bodies[0]));
});

test("authentication and stale-version rejection are not retried or logged verbatim", async () => {
    for (const status of [400, 401, 403, 409]) {
        let calls = 0;
        await assert.rejects(publishUpdate(options, { sleep: noWait, fetchImpl: async () => {
            calls++;
            return new Response(key, { status });
        } }), error => error.message === `Update publication rejected (HTTP ${status}).`);
        assert.equal(calls, 1);
    }
});

test("network errors are bounded and do not disclose credentials", async () => {
    let calls = 0;
    await assert.rejects(publishUpdate(options, { sleep: noWait, fetchImpl: async () => {
        calls++;
        throw new Error(`request failed with credential ${key}`);
    } }), error => !error.message.includes(key) && error.message.includes("three network attempts"));
    assert.equal(calls, 3);
});

test("requires the server to confirm the exact version and a publication timestamp", async () => {
    for (const data of [{ ...record, version: "1.9.0" }, { ...record, releaseUrl: "https://example.test" }, { ...record, publishedAt: "invalid" }, {}]) {
        await assert.rejects(publishUpdate(options, { fetchImpl: async () => Response.json(data) }), /did not confirm/);
    }
    await assert.rejects(publishUpdate(options, { fetchImpl: async () => new Response("not-json") }), /invalid JSON/);
});
