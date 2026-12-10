// Distra Sync's envelope and merge rules (src/plugins/core/distrasync/envelope.ts, docs/SYNC.md).

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { outputFiles } = await build({
    entryPoints: [path.join(root, "src/plugins/core/distrasync/envelope.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});
const { merge, parseEnvelope, emptyEnvelope } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

const envelope = sections => ({ format: "distra-sync", version: 1, sections });

test("parses envelopes and rejects anything else", () => {
    assert.deepEqual(parseEnvelope(""), emptyEnvelope());
    assert.throws(() => parseEnvelope({ hello: 1 }), /Not a Distra sync file/);
    assert.throws(() => parseEnvelope(envelope({}) && { format: "distra-sync", version: 2, sections: {} }), /version 2/);
    const parsed = parseEnvelope(JSON.stringify(envelope({ a: { updatedAt: 5, by: "desktop", data: [1] }, broken: { data: 1 } })));
    assert.deepEqual(Object.keys(parsed.sections), ["a"], "sections without a timestamp are dropped");
});

test("the side that changed a section last wins, per section", () => {
    const remote = envelope({
        pinDms: { updatedAt: 200, by: "desktop", data: "remote pins" },
        blockKeywords: { updatedAt: 100, by: "desktop", data: "remote words" },
    });
    const { pull, push } = merge(remote, {
        pinDms: { updatedAt: 150, data: "local pins" },
        blockKeywords: { updatedAt: 300, data: "local words" },
    }, "ios");
    assert.deepEqual(Object.keys(pull), ["pinDms"]);
    assert.equal(pull.pinDms.data, "remote pins");
    assert.equal(push.sections.blockKeywords.data, "local words");
    assert.equal(push.sections.blockKeywords.by, "ios");
    assert.equal(push.sections.pinDms.data, "remote pins", "the newer remote section is kept in the pushed file");
});

test("a fresh device takes what's there and sends what only it has", () => {
    const remote = envelope({ pinDms: { updatedAt: 50, by: "desktop", data: "remote" } });
    const { pull, push } = merge(remote, { pinDms: { updatedAt: 0, data: "default" }, timezones: { updatedAt: 0, data: "zones" } }, "ios");
    assert.equal(pull.pinDms.data, "remote");
    assert.equal(push.sections.timezones.data, "zones");
});

test("nothing to push when both sides agree", () => {
    const remote = envelope({ pinDms: { updatedAt: 50, by: "ios", data: "same" } });
    const { pull, push } = merge(remote, { pinDms: { updatedAt: 50, data: "same" } }, "ios");
    assert.deepEqual(pull, {});
    assert.equal(push, null);
});
