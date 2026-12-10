// Per-plugin resource tracking, so stopping a plugin undoes everything it set up even when its
// own onUnload/stop forgets to (common in older Vendetta/Bunny/Enmity plugins).
//
// Plugin code is evaluated with a sourceURL per plugin (see ../fetch.ts `evaluate`), so a stack
// trace says which plugin called something. Patches made through Distra's patcher, Flux
// subscriptions and interceptors, and slash commands are attributed to the plugin whose code
// called them *directly* (the first frame outside Distra); a Discord function that happens to be
// called from plugin code is not the plugin's, so its subscriptions are left alone. Timers can't
// be attributed this way cheaply, so the flavor wrappers hand plugin code scoped timer functions.

import { Logger } from "@/lib/logger";
import { after, before, instead } from "@/lib/patcher";

const logger = new Logger("PluginScope");

/** sourceURL (as it shows in stack frames) -> plugin id */
const sources = new Map<string, string>();
/** plugin id -> cleanups for what its code set up */
const owned = new Map<string, Set<() => unknown>>();

export function registerPluginSource(sourceURL: string, pluginId: string) {
    sources.set(sourceURL.replace(/\s/g, "%20"), pluginId);
}

// "at fn (location:1:2)" (Hermes, V8) or "at location:1:2" (V8, anonymous functions).
const FRAME_LOCATION = /^\s*at (?:.*\(([^()]*?)(?::\d+:\d+)?\)|([^\s()]+?)(?::\d+:\d+)?)\s*$/;

/** The plugin whose evaluated code appears in `stack`, or undefined. `direct`: only if no Discord frame comes first. */
export function pluginFromStack(stack: string | undefined, direct = false): string | undefined {
    if (!stack || !sources.size) return undefined;
    for (const line of stack.split("\n")) {
        const match = FRAME_LOCATION.exec(line);
        const location = match?.[1] ?? match?.[2];
        if (location === undefined) continue;
        const id = sources.get(location);
        if (id) return id;
        // Discord's bundle; Hermes writes its frames as "address at <path>".
        if (direct && location.startsWith("address at ") && !location.includes("InternalBytecode")) return undefined;
    }
    return undefined;
}

/** The plugin that called the current function directly, if any. */
export function callingPlugin(): string | undefined {
    if (!sources.size || !owned.size) return undefined;
    return pluginFromStack(new Error().stack, true);
}

function trackFor(id: string, cleanup: () => unknown): () => void {
    const set = owned.get(id);
    if (!set) return () => { };
    set.add(cleanup);
    return () => void set.delete(cleanup);
}

/** Starts tracking resources for a plugin about to start. */
export function openScope(id: string) {
    owned.set(id, new Set());
}

/** Undoes everything still tracked for a plugin (after its own stop/onUnload ran). Returns how many. */
export function closeScope(id: string): number {
    const set = owned.get(id);
    owned.delete(id);
    if (!set?.size) return 0;
    let count = 0;
    for (const cleanup of set) {
        try {
            cleanup();
            count++;
        } catch (e) {
            logger.warn(`Cleanup for ${id} failed`, e);
        }
    }
    return count;
}

/** Wraps an unpatch/unsubscribe-style function: it's tracked for the calling plugin and untracked when called. */
export function trackCaller<T extends (...args: any[]) => any>(undo: T): T {
    const owner = callingPlugin();
    if (!owner) return undo;
    let untrack = () => { };
    const wrapped = ((...args: any[]) => {
        untrack();
        return undo(...args);
    }) as T;
    untrack = trackFor(owner, wrapped);
    return wrapped;
}

// ---------------------------------------------------------------- patches

/** Distra's global (Vendetta-style) patcher functions, with the calling plugin's patches tracked. */
export const trackedPatcher = {
    before: (...args: Parameters<typeof before>) => trackCaller(before(...args)),
    after: (...args: Parameters<typeof after>) => trackCaller(after(...args)),
    instead: (...args: Parameters<typeof instead>) => trackCaller(instead(...args)),
};

// ---------------------------------------------------------------- Flux

let fluxInstalled = false;

/**
 * Tracks Flux subscriptions and interceptors that plugin code adds, so they're removed when the
 * plugin stops. Patches the dispatcher instance once; the cost is one stack capture per
 * subscribe while plugins are running (Discord subscribes rarely after startup).
 */
export function installFluxTracking(dispatcher: any) {
    if (fluxInstalled || !dispatcher || typeof dispatcher.subscribe !== "function") return;
    fluxInstalled = true;

    const subscribe = dispatcher.subscribe;
    const unsubscribe = dispatcher.unsubscribe;
    // handler -> type -> untrack, so unsubscribe stops tracking.
    const tracked = new Map<unknown, Map<string, () => void>>();

    dispatcher.subscribe = function (this: any, type: string, handler: any, ...rest: any[]) {
        const result = subscribe.call(this, type, handler, ...rest);
        const owner = callingPlugin();
        if (owner) {
            const self = this;
            const untrack = trackFor(owner, () => {
                tracked.get(handler)?.delete(type);
                unsubscribe.call(self, type, handler);
            });
            let byType = tracked.get(handler);
            if (!byType) tracked.set(handler, byType = new Map());
            byType.set(type, untrack);
        }
        return result;
    };
    dispatcher.unsubscribe = function (this: any, type: string, handler: any, ...rest: any[]) {
        const byType = tracked.get(handler);
        byType?.get(type)?.();
        byType?.delete(type);
        if (byType && !byType.size) tracked.delete(handler);
        return unsubscribe.call(this, type, handler, ...rest);
    };

    if (typeof dispatcher.addInterceptor === "function") {
        const addInterceptor = dispatcher.addInterceptor;
        dispatcher.addInterceptor = function (this: any, interceptor: any, ...rest: any[]) {
            const result = addInterceptor.call(this, interceptor, ...rest);
            const owner = callingPlugin();
            if (owner) {
                const self = this;
                trackFor(owner, () => {
                    const list = self._interceptors;
                    if (Array.isArray(list)) {
                        const index = list.indexOf(interceptor);
                        if (index !== -1) list.splice(index, 1);
                    }
                });
            }
            return result;
        };
    }
}

// ---------------------------------------------------------------- timers

export interface TimerScope {
    setTimeout: typeof setTimeout;
    setInterval: typeof setInterval;
    clearTimeout: typeof clearTimeout;
    clearInterval: typeof clearInterval;
    dispose(): number;
}

/** Timer functions for plugin code that remember what's pending, so stopping the plugin clears them. */
export function createTimerScope(): TimerScope {
    const timeouts = new Set<any>();
    const intervals = new Set<any>();
    return {
        setTimeout: ((handler: any, ms?: number, ...args: any[]) => {
            if (typeof handler !== "function") return setTimeout(handler, ms, ...args);
            const id = setTimeout(() => {
                timeouts.delete(id);
                handler(...args);
            }, ms);
            timeouts.add(id);
            return id;
        }) as typeof setTimeout,
        setInterval: ((handler: any, ms?: number, ...args: any[]) => {
            const id = setInterval(handler, ms, ...args);
            intervals.add(id);
            return id;
        }) as typeof setInterval,
        clearTimeout: ((id: any) => {
            timeouts.delete(id);
            clearTimeout(id);
        }) as typeof clearTimeout,
        clearInterval: ((id: any) => {
            intervals.delete(id);
            clearInterval(id);
        }) as typeof clearInterval,
        dispose() {
            const count = timeouts.size + intervals.size;
            timeouts.forEach(id => clearTimeout(id));
            intervals.forEach(id => clearInterval(id));
            timeouts.clear();
            intervals.clear();
            return count;
        },
    };
}

/** Parameter names and values that shadow the global timer functions inside evaluated plugin code. */
export const TIMER_PARAMS = "setTimeout,setInterval,clearTimeout,clearInterval";
export const timerArgs = (timers: TimerScope) => [timers.setTimeout, timers.setInterval, timers.clearTimeout, timers.clearInterval];
