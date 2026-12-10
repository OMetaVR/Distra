// The Vendetta API surface Server Drawer was written against, backed by Distra's own modules.
// Server Drawer started as kmmiio99o's Vendetta plugin (GPL-3.0, github.com/kmmiio99o/vd-plugins,
// with Rosie); Distra carried it with patches until it became a core plugin.

import { createPatcher } from "@/lib/patcher";
import { find as metroFind, findAll as metroFindAll, fromPredicate } from "@/metro";

export { useProxy } from "@/core/storage";
export { findAssetId as getAssetIDByName } from "@/lib/assets";
export { findByName, findByProps, findByStoreName } from "@/metro";
export { React, ReactNative } from "@/metro/common";
export { semanticColors } from "@/ui/color";
export { Forms } from "@/ui/components";

/** Vendetta's find(): a bare predicate. */
export const find = (predicate: (exports: any) => boolean) => metroFind(fromPredicate(predicate, ""));
export const findAll = (predicate: (exports: any) => boolean) => metroFindAll(fromPredicate(predicate, ""));

export const patcher = createPatcher("ServerDrawer");
export const after = (method: string, parent: any, callback: (args: any[], ret: any) => any, once?: boolean) => patcher.after(method, parent, callback, once);
export const before = (method: string, parent: any, callback: (args: any[]) => any, once?: boolean) => patcher.before(method, parent, callback, once);

/** The plugin's settings (same file as the Vendetta version, so they carry over); set by ../index.ts before the plugin loads. */
export let storage: Record<string, any> = {};
export const setStorage = (value: Record<string, any>) => void (storage = value);
