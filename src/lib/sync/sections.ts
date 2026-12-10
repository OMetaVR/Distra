// What Distra Sync shares, and how each plugin's settings map to the shared format (docs/SYNC.md).

import * as blockKeywords from "@/plugins/core/blockkeywords/settings";
import * as pinDms from "@/plugins/core/pindms/settings";
import * as timezones from "@/plugins/core/timezones/settings";

export interface SyncSection {
    id: string;
    label: string;
    description: string;
    /** The plugin's settings proxy (loaded on first use). */
    load(): Promise<object>;
    read(): unknown;
    write(data: any): void;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null));

export const SECTIONS: SyncSection[] = [
    {
        id: "pinDms",
        label: "Pin DMs",
        description: "Categories and the DMs pinned in them",
        load: async () => (await pinDms.loadSettings(), pinDms.settings),
        read: () => ({
            categories: clone(pinDms.settings.categories ?? {}),
            pinOrder: pinDms.settings.pinOrder,
            canCollapseDmSection: pinDms.settings.canCollapseDmSection,
        }),
        write: data => {
            if (data?.categories && typeof data.categories === "object") pinDms.settings.categories = clone(data.categories);
            if (data?.pinOrder === "recent" || data?.pinOrder === "custom") pinDms.settings.pinOrder = data.pinOrder;
            if (typeof data?.canCollapseDmSection === "boolean") pinDms.settings.canCollapseDmSection = data.canCollapseDmSection;
        },
    },
    {
        id: "blockKeywords",
        label: "Block Keywords",
        description: "Blocked words and how they match",
        load: async () => (await blockKeywords.loadSettings(), blockKeywords.settings),
        read: () => ({
            keywords: [...(blockKeywords.settings.keywords ?? [])],
            useRegex: blockKeywords.settings.useRegex,
            caseSensitive: blockKeywords.settings.caseSensitive,
        }),
        write: data => {
            if (Array.isArray(data?.keywords)) blockKeywords.settings.keywords = data.keywords.filter((k: unknown) => typeof k === "string" && k);
            if (typeof data?.useRegex === "boolean") blockKeywords.settings.useRegex = data.useRegex;
            if (typeof data?.caseSensitive === "boolean") blockKeywords.settings.caseSensitive = data.caseSensitive;
        },
    },
    {
        id: "timezones",
        label: "Timezones",
        description: "Timezones you set for people",
        load: async () => (await timezones.loadSettings(), timezones.settings),
        read: () => ({ zones: clone(timezones.settings.zones ?? {}) }),
        write: data => {
            if (data?.zones && typeof data.zones === "object") timezones.settings.zones = clone(data.zones);
        },
    },
];
