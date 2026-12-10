// Server Drawer: a server drawer above the YouBar, with the Quest Dock and guild bar hidden, a DM tile,
// the Favorites tile, optional server names and a settings screen. Originally kmmiio99o's Vendetta plugin
// (GPL-3.0, with Rosie); Distra shipped it vendored with a large patch until it became a core plugin.
// The plugin code lives in ./plugin unchanged in shape; ./api.ts maps its Vendetta imports to Distra.

import { createElement, useEffect, useState } from "react";

import { createFileStorage } from "@/core/storage";

import { definePlugin } from "../types";
import { patcher, setStorage } from "./api";

/** The Vendetta version's id: its settings file and its on/off state carry over. */
export const LEGACY_ID = "vendetta:kmmiio99o/serverdrawer";

let storageLoaded: Promise<void> | undefined;
async function loadStorage() {
    const { pluginDataPath } = await import("../../paths");
    return storageLoaded ??= createFileStorage<Record<string, any>>(pluginDataPath(LEGACY_ID), {}).then(setStorage);
}

let plugin: { onLoad(): void; onUnload(): void } | undefined;

function SettingsPage() {
    const [Page, setPage] = useState<React.ComponentType | null>(null);
    useEffect(() => {
        void loadStorage().then(() => import("./plugin/ui/Settings")).then(module => setPage(() => module.default));
    }, []);
    return Page ? createElement(Page) : null;
}

export default definePlugin({
    id: "distra:server-drawer",
    manifest: {
        name: "Server Drawer",
        description: "Server Drawer above the YouBar, manage your servers differently! Fully hides the Quest Dock/GuildsBar, adds a DM tile, optional server-name labels, and a settings screen.",
        authors: [{ name: "kmmiio99o", id: "879393496627306587" }, { name: "Rosie", id: "1356936317501571214" }, { name: "Distra" }],
        version: "2.0.0",
    },
    requiresRestart: true,
    async start() {
        await loadStorage();
        // Imported here, not at the top: the plugin looks up Discord modules as it loads.
        plugin = (await import("./plugin/index")).default;
        plugin.onLoad();
    },
    stop() {
        try {
            plugin?.onUnload();
        } finally {
            patcher.unpatchAll();
        }
    },
    SettingsComponent: SettingsPage,
});
