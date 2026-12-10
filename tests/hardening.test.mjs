// Plugin teardown, crash blame and settings backups (src/plugins/scope.ts, blame.ts, core/storage.ts).
// Run with `pnpm test` after `pnpm build`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { boot, createNative, until } from "./harness.mjs";

const ready = ctx => ctx.context.distra != null;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("stopping a plugin undoes what its onUnload forgot", async () => {
    const base = "https://example.com/plugins/leaky/";
    const ctx = boot({
        fetchRoutes: {
            [`${base}manifest.json`]: JSON.stringify({ name: "Leaky", main: "index.js" }),
            [`${base}index.js`]: `({
                onLoad() {
                    const L = globalThis.leak = { ticks: 0, flux: 0, intercepted: 0, patched: 0 };
                    setInterval(() => L.ticks++, 5);
                    const D = vendetta.metro.findByProps("_interceptors", "dispatch");
                    D.subscribe("LEAK_TEST", () => L.flux++);
                    D.addInterceptor(event => { if (event.type === "LEAK_TEST") L.intercepted++; return false; });
                    globalThis.vendetta.patcher.after("createList", vendetta.metro.findByProps("createList"), () => { L.patched++; });
                    vendetta.commands.registerCommand({ name: "leaky", description: "x", options: [], execute() {} });
                },
                onUnload() {},
            })`,
        },
    });
    await until(() => ready(ctx));
    const { plugins, metro } = ctx.context.distra;
    const dispatcher = metro.findByProps("_interceptors", "dispatch");
    const commands = () => metro.findByProps("getBuiltInCommands").getBuiltInCommands([1], true, false).map(c => c.name);

    await plugins.installPlugin(base);
    await wait(30);
    dispatcher.dispatch({ type: "LEAK_TEST" });
    metro.findByProps("createList").createList({ sections: [] });
    const leak = ctx.context.leak;
    assert.ok(leak.ticks > 0);
    assert.deepEqual([leak.flux, leak.intercepted, leak.patched], [1, 1, 1]);
    assert.ok(commands().includes("leaky"));

    await plugins.disablePlugin(base);
    const ticks = leak.ticks;
    await wait(30);
    dispatcher.dispatch({ type: "LEAK_TEST" });
    metro.findByProps("createList").createList({ sections: [] });
    assert.equal(leak.ticks, ticks, "interval cleared");
    assert.deepEqual([leak.flux, leak.intercepted, leak.patched], [1, 1, 1], "subscription, interceptor and patch removed");
    assert.ok(!commands().includes("leaky"), "command removed");
});

test("Distra's own Flux subscriptions are not attributed to plugins", async () => {
    const ctx = boot();
    await until(() => ready(ctx));
    const dispatcher = ctx.context.distra.metro.findByProps("_interceptors", "dispatch");
    let calls = 0;
    dispatcher.subscribe("OWN_TEST", () => calls++);
    dispatcher.dispatch({ type: "OWN_TEST" });
    assert.equal(calls, 1);
});

test("a plugin that throws at launch is turned off; the others keep running", async () => {
    const broken = "https://example.com/plugins/broken-at-launch/";
    const fine = "https://example.com/plugins/fine/";
    const first = boot({
        fetchRoutes: {
            [`${broken}manifest.json`]: JSON.stringify({ name: "Broken At Launch", main: "index.js" }),
            [`${broken}index.js`]: `({ onLoad() { if (globalThis.relaunched) throw new Error("launch boom"); } })`,
            [`${fine}manifest.json`]: JSON.stringify({ name: "Fine", main: "index.js" }),
            [`${fine}index.js`]: `({ onLoad() { globalThis.fineLoaded = true; } })`,
        },
    });
    await until(() => ready(first));
    await first.context.distra.plugins.installPlugin(broken);
    await first.context.distra.plugins.installPlugin(fine);
    await until(() => first.native.fs.get("plugins/index.json")?.includes("Fine"));

    const relaunched = boot({ native: createNative({ files: Object.fromEntries(first.native.fs) }), globals: { relaunched: true } });
    await until(() => relaunched.context.fineLoaded === true);
    const record = relaunched.context.distra.plugins.plugins[broken];
    await until(() => record.enabled === false);
    assert.match(record.error, /Turned off automatically.*launch boom/);
    assert.equal(relaunched.context.distra.plugins.isRunning(fine), true);
    const crumb = JSON.parse(relaunched.native.fs.get("state/plugin-boot.json"));
    assert.deepEqual(crumb.starting, [], "breadcrumb cleared once startup settled");
});

test("plugins the tweak quarantined after a crash loop stay off for that launch", async () => {
    const id = "https://example.com/plugins/suspect/";
    const first = boot({
        fetchRoutes: {
            [`${id}manifest.json`]: JSON.stringify({ name: "Suspect", main: "index.js" }),
            [`${id}index.js`]: "({ onLoad() { globalThis.suspectLoaded = true; } })",
        },
    });
    await until(() => ready(first));
    await first.context.distra.plugins.installPlugin(id);
    await until(() => first.native.fs.get("plugins/index.json")?.includes("Suspect"));
    const recent = JSON.parse(first.native.fs.get("state/plugin-boot.json")).recentlyEnabled.map(entry => entry.id);
    assert.ok(recent.includes(id), "turning a plugin on records it as a suspect");

    const relaunched = boot({
        native: createNative({ files: Object.fromEntries(first.native.fs) }),
        loader: { safeMode: { enabled: false, reason: null, failedBoots: 3, quarantine: [id] } },
    });
    await until(() => ready(relaunched));
    await wait(50);
    assert.equal(relaunched.context.suspectLoaded, undefined);
    const record = relaunched.context.distra.plugins.plugins[id];
    assert.equal(record.enabled, false);
    assert.match(record.error, /Turned off automatically/);
});

test("a damaged settings file is restored from its last good copy", async () => {
    const original = JSON.stringify({ developerSettings: true });
    const first = boot({ native: createNative({ files: { "settings.json": original } }) });
    await until(() => ready(first));
    assert.equal(first.context.distra.settings.developerSettings, true);
    first.context.distra.settings.developerSettings = false;
    // The first save of a session keeps the file it replaced.
    await until(() => first.native.fs.get("settings.json.bak") === original);
    await until(() => JSON.parse(first.native.fs.get("settings.json")).developerSettings === false);

    const files = Object.fromEntries(first.native.fs);
    files["settings.json"] = "{ damaged";
    const relaunched = boot({ native: createNative({ files }) });
    await until(() => ready(relaunched));
    assert.equal(relaunched.context.distra.settings.developerSettings, true);
});

test("a vendored plugin that became a core plugin keeps its on/off state, and the old entry stays", async () => {
    const files = { "plugins/builtins.json": JSON.stringify({ "vendetta:kmmiio99o/serverdrawer": { enabled: true } }) };
    const ctx = boot({ native: createNative({ files }) });
    await until(() => ready(ctx));
    await until(() => ctx.native.fs.get("plugins/builtins.json")?.includes("distra:server-drawer"));
    const state = JSON.parse(ctx.native.fs.get("plugins/builtins.json"));
    assert.equal(state["vendetta:kmmiio99o/serverdrawer"].enabled, true, "kept for older Distra versions");
    const record = ctx.context.distra.plugins.getRecord("distra:server-drawer");
    assert.equal(record.builtin.requiresRestart, true);
    // The fake Discord here has no dock to patch, so Server Drawer fails to start and crash blame turns it
    // off; that only happens to a plugin that launched enabled, which is what the migration should do.
    assert.ok(record.enabled || /Turned off automatically/.test(record.error ?? ""), "started enabled");
});
