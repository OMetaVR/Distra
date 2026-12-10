// Per-plugin crash isolation: a plugin that breaks gets turned off on its own instead of taking
// the rest of Distra (or Discord) down with it.
//
//   - A plugin whose start throws while Discord launches is turned off, and the user is told.
//   - A fatal error the error guard contains is blamed on the plugin whose code is on its stack;
//     during the first seconds after launch, or when it keeps happening, that plugin is turned off.
//   - For hard crashes (the process dies, so none of the above can run), state/plugin-boot.json
//     keeps a breadcrumb: the plugins still starting, and the ones just turned on. On a crash loop
//     the tweak (DSTBootGuard.m) turns off those suspects for one launch before falling back to
//     safe mode; they arrive here as `loader.safeMode.quarantine`.

import { readJSON, writeJSON } from "@/core/fs";
import { isForeignLoader, loader } from "@/core/loader";
import { Logger } from "@/lib/logger";

const logger = new Logger("CrashBlame");
const BREADCRUMB = "state/plugin-boot.json";
/** Fatal errors in this window after launch turn the plugin off on the first one. */
const STARTUP_WINDOW_MS = 20_000;
/** Later, this many contained fatal errors within REPEAT_WINDOW_MS do. */
const REPEAT_LIMIT = 3;
const REPEAT_WINDOW_MS = 60_000;
const RECENT_KEEP_MS = 30 * 60_000;

interface Breadcrumb {
    starting: string[];
    recentlyEnabled: { id: string; at: number }[];
}

let crumb: Breadcrumb = { starting: [], recentlyEnabled: [] };
let launchedAt = Date.now();
const fatalTimes = new Map<string, number[]>();
let turnOff: ((id: string, reason: string) => void) | undefined;
let notify: ((message: string) => void) | undefined;

function save() {
    if (isForeignLoader) return Promise.resolve();
    return writeJSON(BREADCRUMB, crumb).catch(e => logger.warn("Could not save the plugin breadcrumb", e));
}

/** Plugin ids the tweak turned off for this launch after a crash loop. */
export const quarantined = (): string[] => {
    const list = (loader.safeMode as any).quarantine;
    return Array.isArray(list) ? list.filter((id: unknown) => typeof id === "string") : [];
};

/**
 * Wires blame to the plugin manager: `disable` turns a plugin off (persisted) with a reason,
 * `toast` tells the user.
 */
export function initBlame(disable: (id: string, reason: string) => void, toast: (message: string) => void) {
    turnOff = disable;
    notify = toast;
    launchedAt = Date.now();
}

/** Records the plugins about to start; written before any of them runs. */
export async function beginStartup(ids: string[]) {
    const previous = await readJSON<Partial<Breadcrumb>>(BREADCRUMB).catch(() => null);
    const now = Date.now();
    crumb = {
        starting: ids,
        recentlyEnabled: (previous?.recentlyEnabled ?? []).filter(entry => entry && now - entry.at < RECENT_KEEP_MS),
    };
    await save();
}

/** All startup plugins have settled. */
export function endStartup() {
    crumb.starting = [];
    void save();
}

/** The user turned a plugin on: if Discord starts crash-looping now, it's the first suspect. */
export function noteEnabled(id: string) {
    const now = Date.now();
    crumb.recentlyEnabled = [...crumb.recentlyEnabled.filter(entry => entry.id !== id && now - entry.at < RECENT_KEEP_MS), { id, at: now }];
    void save();
}

/** A plugin turned off or removed is no longer a suspect. */
export function forget(id: string) {
    if (!crumb.recentlyEnabled.some(entry => entry.id === id)) return;
    crumb.recentlyEnabled = crumb.recentlyEnabled.filter(entry => entry.id !== id);
    void save();
}

/** Clears "just turned on" once a launch has proven stable with it. */
export function markStable() {
    // Plugins turned on during this launch haven't been through a launch of their own yet.
    const keep = crumb.recentlyEnabled.filter(entry => entry.at >= launchedAt);
    if (keep.length === crumb.recentlyEnabled.length && !crumb.starting.length) return;
    crumb = { starting: [], recentlyEnabled: keep };
    void save();
}

/** A plugin threw while starting at launch. */
export function blameStartFailure(id: string, name: string, error: unknown) {
    turnOff?.(id, `Turned off automatically: it failed to start (${shortMessage(error)})`);
    logger.error(`${name} failed to start and was turned off`, error);
    return name;
}

/** A fatal error the error guard contained came from this plugin's code. */
export function blameFatal(id: string, name: string, error: unknown) {
    const now = Date.now();
    const times = [...(fatalTimes.get(id) ?? []).filter(at => now - at < REPEAT_WINDOW_MS), now];
    fatalTimes.set(id, times);
    const atLaunch = now - launchedAt < STARTUP_WINDOW_MS;
    if (!atLaunch && times.length < REPEAT_LIMIT) return false;
    fatalTimes.delete(id);
    turnOff?.(id, `Turned off automatically: it crashed ${atLaunch ? "while Discord was starting" : `${times.length} times in a minute`} (${shortMessage(error)})`);
    notify?.(`${name} kept crashing, so Distra turned it off`);
    logger.error(`${name} was turned off after a fatal error`, error);
    return true;
}

const shortMessage = (error: unknown) => String((error as any)?.message ?? error).split("\n")[0].slice(0, 160);
