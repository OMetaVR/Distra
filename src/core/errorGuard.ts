// React Native treats an exception thrown from an event handler (a button's onPress, a
// timer, a Flux callback) as fatal, and Discord's release build then terminates the whole
// app. When the stack shows the error came from a plugin (or Distra), we log it and carry
// on instead: a plugin's bug shouldn't cost the user their session.
//
// The guard stays the outermost handler: handlers installed later (Discord's Sentry setup) are
// kept *inside* it. Sentry latches after one fatal ("Encountered multiple fatals in a row") and
// swallows every later one, so with Sentry on top the guard only ever saw the first error; it
// also reported plugin crashes to Discord.

import { logger } from "@/lib/logger";
import { pluginFromStack } from "@/plugins/scope";

const OUR_FRAME = /\b(?:vendetta|enmity|bunny|aliucord|revenge|distra):/;
const TOAST_EVERY_MS = 5_000;

let installed = false;
/** While above 0, every error reported to the global handler is dropped (see `whileSilenced`). */
let silenced = 0;

/** Runs `fn` with the global error handler dropping everything (module factories that may throw). */
export function whileSilenced<T>(fn: () => T): T {
    silenced++;
    try {
        return fn();
    } finally {
        silenced--;
    }
}
let lastToast = 0;

/** Called with the plugin a contained fatal error came from; returns true if it handled telling the user. */
let blamePlugin: ((pluginId: string, error: unknown) => boolean) | undefined;
export const setFatalErrorBlame = (handler: typeof blamePlugin) => void (blamePlugin = handler);

export const isErrorGuardInstalled = () => installed;

export function installErrorGuard(showError: (message: string) => void) {
    const errorUtils = (globalThis as any).ErrorUtils;
    if (installed || typeof errorUtils?.setGlobalHandler !== "function") return;
    installed = true;

    let inner: ((error: any, isFatal?: boolean) => unknown) | undefined = errorUtils.getGlobalHandler?.();
    const setGlobalHandler = errorUtils.setGlobalHandler;
    setGlobalHandler.call(errorUtils, (error: any, isFatal?: boolean) => {
        if (silenced > 0) return;
        const stack = String(error?.stack ?? "");
        // Plugins installed from a URL have that URL as their frames' location, not a flavor prefix.
        const plugin = isFatal ? pluginFromStack(stack) : undefined;
        if (isFatal && (plugin || OUR_FRAME.test(stack))) {
            const first = stack.split("\n").find(line => OUR_FRAME.test(line))?.trim();
            logger.error(`Contained an error that would have crashed the app${plugin ? ` (from ${plugin})` : ""}: ${error?.message ?? error}\n  at ${first}`);
            let handled = false;
            try {
                handled = plugin ? blamePlugin?.(plugin, error) ?? false : false;
            } catch { }
            if (!handled && Date.now() - lastToast > TOAST_EVERY_MS) {
                lastToast = Date.now();
                try {
                    showError(`A plugin hit an error: ${String(error?.message ?? error).slice(0, 120)}`);
                } catch { }
            }
            return;
        }
        return inner?.(error, isFatal);
    });
    // Later handlers chain to what came before them through getGlobalHandler, as they expect, and
    // run under the guard.
    errorUtils.setGlobalHandler = (handler: typeof inner) => void (inner = handler);
    errorUtils.getGlobalHandler = () => inner;
}
