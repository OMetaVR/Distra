import { createFileStorage } from "@/core/storage";

export interface DistraSyncSettings {
    backend: "none" | "gist" | "endpoint";
    gist: { token: string; id: string };
    endpoint: { url: string; token: string };
    /** Section ids to sync. */
    enabled: Record<string, boolean>;
    /** When each section last changed here (ms); drives the merge. */
    localUpdatedAt: Record<string, number>;
    lastSync: number;
    lastError: string;
}

export const defaults: DistraSyncSettings = {
    backend: "none",
    gist: { token: "", id: "" },
    endpoint: { url: "", token: "" },
    enabled: { pinDms: true, blockKeywords: true, timezones: true },
    localUpdatedAt: {},
    lastSync: 0,
    lastError: "",
};

export let settings: DistraSyncSettings = JSON.parse(JSON.stringify(defaults));

export async function loadSettings() {
    settings = await createFileStorage<DistraSyncSettings>("plugins/data/core-distrasync.json", defaults);
    settings.gist = { ...defaults.gist, ...settings.gist };
    settings.endpoint = { ...defaults.endpoint, ...settings.endpoint };
    settings.enabled = { ...defaults.enabled, ...settings.enabled };
    settings.localUpdatedAt ??= {};
}
