// Signed OTA JS bundle update checker. Native code (tweak/Sources/DSTOta.m) verifies
// the manifest's ECDSA P-256 signature and payload SHA-256 hashes before staging, and
// rolls back automatically if a newly staged bundle crashes before stabilizing.

import { callNative } from "@/core/bridge";
import { isForeignLoader, isSafeMode, loader } from "@/core/loader";
import { loaderConfig } from "@/core/settings";
import { findAssetId } from "@/lib/assets";
import { logger } from "@/lib/logger";
import { showToast } from "@/ui/toasts";

export type OtaChannel = "stable" | "beta";

export interface OtaSlot {
    version: string;
    channel?: string;
    bundleSha256: string;
    builtinsSha256?: string;
    attempts?: number;
    verified?: boolean;
    stagedAt?: number;
    promotedAt?: number;
}

export interface OtaStatus {
    hasPublicKey: boolean;
    embeddedVersion: string;
    loaderVersion: string;
    active: OtaSlot | null;
    pending: OtaSlot | null;
    rejected: string[];
    lastRollback: { version: string; reason: string; at: number } | null;
}

export type OtaCheckResult =
    | { state: "up-to-date"; version: string }
    | { state: "staged"; version: string; hasBuiltins: boolean }
    | { state: "rejected"; version: string }
    | { state: "unavailable"; reason: string }
    | { state: "error"; message: string };

const MANIFEST_URLS: Record<OtaChannel, string> = {
    stable: "https://github.com/OMetaVR/Distra/releases/latest/download/distra-ota.json",
    beta: "https://github.com/OMetaVR/Distra/releases/download/beta/distra-ota.json",
};

const listeners = new Set<() => void>();
let cachedStatus: OtaStatus | null = null;

const notify = () => {
    for (const listener of listeners) listener();
};

export function onOtaChange(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export const getCachedOtaStatus = () => cachedStatus;

export function otaChannel(): OtaChannel {
    return loaderConfig.ota?.channel === "beta" ? "beta" : "stable";
}

export function otaManifestUrl(): string {
    const custom = loaderConfig.ota?.manifestUrl?.trim();
    return custom || MANIFEST_URLS[otaChannel()];
}

export async function refreshOtaStatus(): Promise<OtaStatus | null> {
    if (isForeignLoader) return null;
    try {
        cachedStatus = await callNative<OtaStatus>("ota.status");
        notify();
        return cachedStatus;
    } catch {
        // Older native tweak without ota.status bridge handler.
        return null;
    }
}

export async function checkForOtaUpdate({ manual = false }: { manual?: boolean } = {}): Promise<OtaCheckResult> {
    if (isForeignLoader) return { state: "unavailable", reason: "Not running inside Distra tweak" };
    const status = await refreshOtaStatus();
    if (!status) return { state: "unavailable", reason: "Installed tweak does not support OTA updates" };
    if (!status.hasPublicKey) return { state: "unavailable", reason: "No OTA public key embedded" };

    const url = otaManifestUrl();
    let text: string;
    try {
        const response = await fetch(url, { cache: "no-store" } as RequestInit);
        if (response.status === 404) return { state: "unavailable", reason: `No OTA manifest published for ${otaChannel()}` };
        if (!response.ok) return { state: "error", message: `Update check failed (HTTP ${response.status})` };
        text = await response.text();
    } catch (e) {
        return { state: "error", message: `Could not reach update server: ${e instanceof Error ? e.message : String(e)}` };
    }

    let manifest: any;
    try {
        manifest = JSON.parse(text);
    } catch {
        return { state: "error", message: "Update manifest is not valid JSON" };
    }

    const version = typeof manifest?.version === "string" ? manifest.version : "";
    if (!version) return { state: "error", message: "Update manifest is missing version" };

    const running = loader.bundle.source === "ota" ? loader.bundle.version : status.embeddedVersion;
    if (version === running || version === status.pending?.version) {
        return { state: "up-to-date", version };
    }
    if (!manual && status.rejected.includes(version)) {
        logger.warn(`Skipping previously rolled-back OTA update ${version}`);
        return { state: "rejected", version };
    }

    try {
        const installed = await callNative<{ version: string; staged: boolean; hasBuiltins: boolean }>("ota.install", text);
        await refreshOtaStatus();
        logger.info(`OTA update ${installed.version} verified and staged`);
        return { state: "staged", version: installed.version, hasBuiltins: !!installed.hasBuiltins };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logger.warn(`OTA update rejected: ${message}`);
        return { state: "error", message };
    }
}

export async function clearOtaUpdate(): Promise<void> {
    await callNative("ota.clear");
    await refreshOtaStatus();
}

/** Background update check after startup finishes. */
export async function initOtaCheck() {
    if (isForeignLoader || isSafeMode()) return;
    const status = await refreshOtaStatus();
    if (!status) return;

    if (status.lastRollback && Date.now() - status.lastRollback.at < 120_000 && loader.bundle.source !== "custom-url") {
        showToast(`Rolled back update ${status.lastRollback.version}`, findAssetId("WarningIcon"));
    }

    if (loader.bundle.source === "custom-url") return;
    if (loaderConfig.ota?.enabled === false) return;

    const result = await checkForOtaUpdate({ manual: false });
    if (result.state === "staged") {
        showToast(`Distra ${result.version} ready; reload to apply`, findAssetId("DownloadIcon"));
    }
}
