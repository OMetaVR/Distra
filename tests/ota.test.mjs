import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    canonicalSigningMessage,
    parseHeaderPublicKey,
    rawPublicKeyBytes,
    signManifest,
    verifyManifest,
} from "../scripts/sign-ota.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("pinned OTA public key header parses to a valid 65-byte P-256 point", () => {
    const header = readFileSync(path.join(root, "tweak", "Sources", "DSTOtaKey.h"), "utf8");
    const raw = parseHeaderPublicKey(header);
    assert.ok(raw, "DSTOtaKey.h should contain a 65-byte kDistraOtaPublicKey");
    assert.equal(raw.length, 65);
    assert.equal(raw[0], 0x04);
});

test("signManifest and verifyManifest validate signatures and reject tampering", () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "distra-ota-test-"));
    try {
        const bundlePath = path.join(temp, "distra.js");
        const builtinsPath = path.join(temp, "builtins.json");
        writeFileSync(bundlePath, "console.log('distra ota');\n");
        writeFileSync(builtinsPath, JSON.stringify({ plugins: [] }));

        const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
        const pem = privateKey.export({ type: "pkcs8", format: "pem" });
        const rawPub = rawPublicKeyBytes(publicKey);

        const manifest = signManifest({
            version: "0.1.5+abc1234",
            channel: "stable",
            minLoaderVersion: "0.1.4",
            baseUrl: "https://example.test/releases/v0.1.5",
            bundlePath,
            builtinsPath,
            privateKeyPem: pem,
        });

        assert.equal(canonicalSigningMessage(manifest).split("\n")[0], "distra-ota-v1");
        assert.deepEqual(verifyManifest(manifest, rawPub, { bundlePath, builtinsPath }), { ok: true });

        // Tampering with version breaks signature
        const tamperedVersion = { ...manifest, version: "0.1.6+evil" };
        assert.equal(verifyManifest(tamperedVersion, rawPub).ok, false);

        // Tampering with minLoaderVersion breaks signature
        const tamperedMin = { ...manifest, minLoaderVersion: "0.1.0" };
        assert.equal(verifyManifest(tamperedMin, rawPub).ok, false);

        // Wrong public key fails signature
        const otherPub = rawPublicKeyBytes(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey);
        assert.equal(verifyManifest(manifest, otherPub).ok, false);

        // Tampered bundle bytes fail SHA-256 check
        writeFileSync(bundlePath, "console.log('tampered');\n");
        const hashMismatch = verifyManifest(manifest, rawPub, { bundlePath });
        assert.equal(hashMismatch.ok, false);
        assert.match(hashMismatch.error, /sha256 mismatch/i);
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
});
