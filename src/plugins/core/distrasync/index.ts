// Distra Sync: keeps Pin DMs, Block Keywords and Timezones the same on Distra for iOS and Distra
// Desktop (and between phones), through a file in a GitHub Gist or on your own server.
// The format and merge rules are in docs/SYNC.md and ./envelope.ts.

import { subscribe } from "@/core/storage";
import { Logger } from "@/lib/logger";
import { ReactNative } from "@/metro/common";

import { definePlugin } from "../types";
import { currentBackend } from "./backends";
import { type LocalSection, merge, parseEnvelope } from "./envelope";
import { SECTIONS } from "./sections";
import { loadSettings, settings } from "./settings";
import SettingsPage from "./SettingsPage";

const logger = new Logger("DistraSync");
const SYNC_EVERY_MS = 5 * 60_000;
const AFTER_CHANGE_MS = 5_000;

let cleanups: (() => void)[] = [];
let applying = false;
let syncing: Promise<string> | undefined;
let changeTimer: ReturnType<typeof setTimeout> | undefined;
const snapshots = new Map<string, string>();

const activeSections = () => SECTIONS.filter(section => settings.enabled[section.id] !== false);

function watch() {
    for (const section of activeSections()) {
        snapshots.set(section.id, JSON.stringify(section.read()));
        void section.load().then(proxy => {
            snapshots.set(section.id, JSON.stringify(section.read()));
            cleanups.push(subscribe(proxy, () => {
                if (applying) return;
                const now = JSON.stringify(section.read());
                if (now === snapshots.get(section.id)) return;
                snapshots.set(section.id, now);
                settings.localUpdatedAt[section.id] = Date.now();
                clearTimeout(changeTimer);
                changeTimer = setTimeout(() => void syncNow().catch(() => { }), AFTER_CHANGE_MS);
            }));
        });
    }
}

/** Pulls, merges and pushes once. Resolves to a short summary. */
export function syncNow(): Promise<string> {
    return syncing ??= (async () => {
        try {
            const backend = currentBackend();
            if (!backend) throw new Error("Choose where to sync first");
            const sections = activeSections();
            await Promise.all(sections.map(section => section.load()));
            const remote = parseEnvelope(await backend.get());
            const local: Record<string, LocalSection> = {};
            for (const section of sections) local[section.id] = { updatedAt: settings.localUpdatedAt[section.id] ?? 0, data: section.read() };

            const { pull, push } = merge(remote, local, "ios");
            applying = true;
            try {
                for (const [id, section] of Object.entries(pull)) {
                    SECTIONS.find(s => s.id === id)?.write(section.data);
                    settings.localUpdatedAt[id] = section.updatedAt;
                    snapshots.set(id, JSON.stringify(SECTIONS.find(s => s.id === id)?.read()));
                }
            } finally {
                applying = false;
            }
            if (push) await backend.put(JSON.stringify(push, null, 2));

            settings.lastSync = Date.now();
            settings.lastError = "";
            const pulled = Object.keys(pull);
            const summary = [pulled.length ? `got ${pulled.join(", ")}` : "", push ? "sent changes" : ""].filter(Boolean).join("; ") || "up to date";
            logger.info(`Synced: ${summary}`);
            return summary;
        } catch (e) {
            settings.lastError = String((e as Error)?.message ?? e);
            logger.warn("Sync failed", e);
            throw e;
        } finally {
            syncing = undefined;
        }
    })();
}

export default definePlugin({
    id: "distra:distra-sync",
    manifest: {
        name: "Distra Sync",
        description: "Keeps Pin DMs, Block Keywords and Timezones in sync with Distra Desktop and your other devices, through a GitHub Gist or your own server.",
        authors: [{ name: "Distra" }],
        version: "1.0.0",
    },
    async start() {
        await loadSettings();
        cleanups = [];
        watch();
        const timer = setInterval(() => {
            if (ReactNative.AppState.currentState === "active" && currentBackend()) void syncNow().catch(() => { });
        }, SYNC_EVERY_MS);
        const appState = ReactNative.AppState.addEventListener("change", (state: string) => {
            if (state === "active" && currentBackend()) void syncNow().catch(() => { });
        });
        cleanups.push(() => clearInterval(timer), () => appState.remove());
        if (currentBackend()) setTimeout(() => void syncNow().catch(() => { }), 3000);
    },
    stop() {
        clearTimeout(changeTimer);
        cleanups.forEach(cleanup => cleanup());
        cleanups = [];
    },
    SettingsComponent: SettingsPage,
    api: { syncNow, sections: SECTIONS, get settings() { return settings; } },
});
