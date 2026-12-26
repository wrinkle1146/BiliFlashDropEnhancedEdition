import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAmoJwt, fetchSignedXpi, NotApprovedError, verifySignedXpi } from "./fetch-amo-xpi.mjs";

const addonId = "biliflashdrop-ee@wrinkle1146.github.io";

/** Builds an XPI with the zip CLI (deflated entries, like AMO's files). */
function makeXpi({ version = "0.25.0", id = addonId, signed = true, updateUrl } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xpi-"));
    const gecko = { id, ...(updateUrl ? { update_url: updateUrl } : {}) };
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version, browser_specific_settings: { gecko }, padding: "x".repeat(500) }));
    const files = ["manifest.json"];
    if (signed) {
        fs.mkdirSync(path.join(dir, "META-INF"));
        for (const name of ["mozilla.rsa", "cose.sig"]) fs.writeFileSync(path.join(dir, "META-INF", name), "sig");
        files.push("META-INF/mozilla.rsa", "META-INF/cose.sig");
    }
    execFileSync("zip", ["-q", "-X", "out.xpi", ...files], { cwd: dir });
    const buffer = fs.readFileSync(path.join(dir, "out.xpi"));
    fs.rmSync(dir, { recursive: true, force: true });
    return buffer;
}

function fakeAmo(states, xpi) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, headers: init.headers ?? {} });
        if (url.endsWith(".xpi")) return new Response(xpi);
        const state = states.length > 1 ? states.shift() : states[0];
        if (state === 404) return new Response("{}", { status: 404 });
        return new Response(JSON.stringify(state), { status: 200 });
    };
    return { calls, fetchImpl };
}

const sha256 = (buffer) => `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;

test("verifySignedXpi accepts a signed XPI for the expected add-on and version", () => {
    assert.deepEqual(verifySignedXpi(makeXpi(), { addonId, version: "0.25.0" }), { addonId, version: "0.25.0" });
});

test("verifySignedXpi rejects unsigned, mismatched or self-updating packages", () => {
    assert.throws(() => verifySignedXpi(makeXpi({ signed: false }), { addonId, version: "0.25.0" }), /not signed/);
    assert.throws(() => verifySignedXpi(makeXpi({ version: "0.24.0" }), { addonId, version: "0.25.0" }), /version is 0.24.0/);
    assert.throws(() => verifySignedXpi(makeXpi({ id: "other@example" }), { addonId, version: "0.25.0" }), /add-on ID/);
    assert.throws(() => verifySignedXpi(makeXpi({ updateUrl: "https://example.com/u.json" }), { addonId, version: "0.25.0" }), /update_url/);
    assert.throws(() => verifySignedXpi(Buffer.from("not a zip"), { addonId, version: "0.25.0" }), /Not a ZIP/);
});

test("fetchSignedXpi waits for approval, then downloads and checks the hash", async () => {
    const xpi = makeXpi();
    const file = { status: "public", url: "https://addons.mozilla.org/firefox/downloads/file/1/x.xpi", hash: sha256(xpi) };
    const { calls, fetchImpl } = fakeAmo([404, { channel: "listed", file: { status: "unreviewed" } }, { channel: "listed", file }], xpi);
    const waits = [];
    const result = await fetchSignedXpi({
        addonId, version: "0.25.0", credentials: { key: "user:1", secret: "s" },
        timeoutMs: 60000, intervalMs: 10, fetchImpl, wait: async (ms) => void waits.push(ms), log: () => undefined,
    });
    assert.ok(result.buffer.equals(xpi));
    assert.equal(waits.length, 2);
    assert.match(calls[0].url, /\/addons\/addon\/biliflashdrop-ee%40wrinkle1146\.github\.io\/versions\/v0\.25\.0\/$/);
    assert.match(calls[0].headers.Authorization, /^JWT /);
});

test("fetchSignedXpi reports a timeout, a hash mismatch and a rejected version", async () => {
    const xpi = makeXpi();
    const pending = fakeAmo([{ channel: "listed", file: { status: "unreviewed" } }], xpi);
    await assert.rejects(
        fetchSignedXpi({ addonId, version: "0.25.0", timeoutMs: 0, fetchImpl: pending.fetchImpl, log: () => undefined }),
        NotApprovedError,
    );

    const tampered = fakeAmo([{ channel: "listed", file: { status: "public", url: "https://a/x.xpi", hash: "sha256:00" } }], xpi);
    await assert.rejects(fetchSignedXpi({ addonId, version: "0.25.0", fetchImpl: tampered.fetchImpl }), /sha256 mismatch/);

    const disabled = fakeAmo([{ channel: "listed", file: { status: "disabled" } }], xpi);
    await assert.rejects(fetchSignedXpi({ addonId, version: "0.25.0", fetchImpl: disabled.fetchImpl }), /rejected or disabled/);

    const unlisted = fakeAmo([{ channel: "unlisted", file: { status: "public", url: "https://a/x.xpi" } }], xpi);
    await assert.rejects(fetchSignedXpi({ addonId, version: "0.25.0", fetchImpl: unlisted.fetchImpl }), /expected listed/);
});

test("createAmoJwt signs a short-lived HS256 token", () => {
    const token = createAmoJwt("user:1", "secret", 1000);
    const [header, payload, signature] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.deepEqual({ iss: claims.iss, iat: claims.iat, exp: claims.exp }, { iss: "user:1", iat: 1000, exp: 1060 });
    const expected = crypto.createHmac("sha256", "secret").update(`${header}.${payload}`).digest("base64url");
    assert.equal(signature, expected);
});
