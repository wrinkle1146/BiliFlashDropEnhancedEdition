/**
 * Download the Mozilla-signed XPI of a listed AMO version and verify it.
 *
 * AMO only signs a version once it has been approved, and a version number can
 * exist only once per add-on (listed or unlisted). The GitHub release therefore
 * ships the very file AMO signed instead of signing a second copy.
 *
 * Usage:
 *   node scripts/fetch-amo-xpi.mjs --addon-id biliflashdrop-ee@wrinkle1146.github.io --version 0.25.0 \
 *     --output release-assets/FirefoxExtension.xpi [--timeout-minutes 20] [--interval-seconds 30]
 *
 * FIREFOX_API_KEY / FIREFOX_API_SECRET (AMO JWT credentials) are optional for
 * versions that are already public, and required to see versions still in review.
 *
 * Exit codes: 0 downloaded and verified, 2 not approved within the timeout, 1 error.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

export const AMO_API = "https://addons.mozilla.org/api/v5";
const SIGNATURE_FILES = ["META-INF/mozilla.rsa", "META-INF/cose.sig"];

export class NotApprovedError extends Error {
    constructor(message) {
        super(message);
        this.name = "NotApprovedError";
    }
}

function base64url(input) {
    return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** AMO API authentication: an HS256 JWT valid for at most five minutes. */
export function createAmoJwt(key, secret, now = Math.floor(Date.now() / 1000)) {
    const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({ iss: key, jti: crypto.randomUUID(), iat: now, exp: now + 60 }));
    const signature = base64url(crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest());
    return `${header}.${payload}.${signature}`;
}

function authHeaders(credentials) {
    return credentials?.key && credentials?.secret
        ? { Authorization: `JWT ${createAmoJwt(credentials.key, credentials.secret)}` }
        : {};
}

/** Version details, or null while AMO does not know the version yet. */
export async function getAmoVersion({ addonId, version, credentials, fetchImpl = fetch }) {
    const url = `${AMO_API}/addons/addon/${encodeURIComponent(addonId)}/versions/v${encodeURIComponent(version)}/`;
    const response = await fetchImpl(url, { headers: { Accept: "application/json", ...authHeaders(credentials) } });
    if (response.status === 404 || response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw new Error(`AMO API returned HTTP ${response.status} for ${url}`);
    return response.json();
}

/** Entries of a ZIP archive read from its central directory. */
export function readZipEntries(buffer) {
    const minEocd = 22;
    let eocd = -1;
    for (let offset = buffer.length - minEocd; offset >= Math.max(0, buffer.length - minEocd - 0xffff); offset--) {
        if (buffer.readUInt32LE(offset) === 0x06054b50) {
            eocd = offset;
            break;
        }
    }
    if (eocd < 0) throw new Error("Not a ZIP archive (end of central directory not found)");

    const count = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);
    const entries = new Map();
    for (let i = 0; i < count; i++) {
        if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("Corrupt ZIP central directory");
        const method = buffer.readUInt16LE(offset + 10);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
        entries.set(name, { method, compressedSize, localOffset });
        offset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

export function readZipFile(buffer, entries, name) {
    const entry = entries.get(name);
    if (!entry) return null;
    const local = entry.localOffset;
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`Corrupt ZIP local header for ${name}`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return data;
    if (entry.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
}

/** Checks that the XPI is Mozilla-signed and matches the expected add-on and version. */
export function verifySignedXpi(buffer, { addonId, version }) {
    const entries = readZipEntries(buffer);
    const missing = SIGNATURE_FILES.filter((name) => !entries.has(name));
    if (missing.length) throw new Error(`XPI is not signed by AMO (missing ${missing.join(", ")})`);

    const manifestData = readZipFile(buffer, entries, "manifest.json");
    if (!manifestData) throw new Error("XPI has no manifest.json");
    const manifest = JSON.parse(manifestData.toString("utf8"));
    if (manifest.version !== version) throw new Error(`XPI version is ${manifest.version}, expected ${version}`);
    const gecko = manifest.browser_specific_settings?.gecko ?? manifest.applications?.gecko;
    if (gecko?.id !== addonId) throw new Error(`XPI add-on ID is ${gecko?.id}, expected ${addonId}`);
    if (gecko?.update_url) throw new Error("A listed XPI must not declare update_url");
    return { version: manifest.version, addonId: gecko.id };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait until AMO has approved and signed `version`, then download and verify it.
 * Throws NotApprovedError when the timeout passes first.
 */
export async function fetchSignedXpi({
    addonId,
    version,
    credentials,
    timeoutMs = 0,
    intervalMs = 30000,
    fetchImpl = fetch,
    wait = sleep,
    log = console.log,
}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const details = await getAmoVersion({ addonId, version, credentials, fetchImpl });
        const status = details?.file?.status;
        if (details && details.channel && details.channel !== "listed") {
            throw new Error(`AMO version ${version} is ${details.channel}, expected listed`);
        }
        if (status === "public" && details.file.url) {
            const response = await fetchImpl(details.file.url, { headers: authHeaders(credentials) });
            if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}: ${details.file.url}`);
            const buffer = Buffer.from(await response.arrayBuffer());
            if (details.file.hash) {
                const [algorithm, expected] = details.file.hash.split(":");
                const actual = crypto.createHash(algorithm).update(buffer).digest("hex");
                if (actual !== expected) throw new Error(`XPI ${algorithm} mismatch: expected ${expected}, got ${actual}`);
            }
            verifySignedXpi(buffer, { addonId, version });
            return { buffer, url: details.file.url };
        }
        if (status === "disabled") throw new Error(`AMO version ${version} was rejected or disabled`);

        const state = details ? `status ${status ?? "unknown"}` : "not visible on AMO yet";
        if (Date.now() + intervalMs > deadline) {
            throw new NotApprovedError(`AMO version ${version} is ${state}; not approved within the timeout`);
        }
        log(`AMO version ${version} is ${state}; checking again in ${Math.round(intervalMs / 1000)}s`);
        await wait(intervalMs);
    }
}

function readOption(args, name, fallback) {
    const index = args.indexOf(`--${name}`);
    if (index === -1) return fallback;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    return value;
}

async function main(args) {
    const addonId = readOption(args, "addon-id");
    const version = readOption(args, "version");
    const output = readOption(args, "output");
    if (!addonId || !version || !output) {
        throw new Error("Usage: fetch-amo-xpi.mjs --addon-id <id> --version <x.y.z> --output <file> [--timeout-minutes N] [--interval-seconds N]");
    }
    const timeoutMs = Number(readOption(args, "timeout-minutes", "0")) * 60000;
    const intervalMs = Number(readOption(args, "interval-seconds", "30")) * 1000;
    const credentials = { key: process.env.FIREFOX_API_KEY, secret: process.env.FIREFOX_API_SECRET };

    const { buffer, url } = await fetchSignedXpi({ addonId, version, credentials, timeoutMs, intervalMs });
    fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
    fs.writeFileSync(output, buffer);
    console.log(`Saved signed XPI ${version} from ${url} to ${output} (${buffer.length} bytes)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(error instanceof NotApprovedError ? 2 : 1);
    });
}
