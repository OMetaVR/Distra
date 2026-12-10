import { useEffect, useReducer, useState } from "react";
import { ScrollView } from "react-native";

import { callNative } from "@/core/bridge";
import { loader } from "@/core/loader";
import { reloadApp } from "@/core/native";
import { checkForOtaUpdate, clearOtaUpdate, getCachedOtaStatus, onOtaChange, otaChannel, refreshOtaStatus } from "@/core/ota";
import { loaderConfig, settings } from "@/core/settings";
import { useProxy } from "@/core/storage";
import { findAssetId } from "@/lib/assets";
import { confirm } from "@/ui/alerts";
import { Stack, TableRow, TableRowGroup, TableRowTrailingText, TableSwitchRow, Text } from "@/ui/components";
import { showToast } from "@/ui/toasts";

const Icon = ({ name }: { name: string }) => <TableRow.Icon source={findAssetId(name)} />;

function InfoRow({ label, value, icon }: { label: string; value: string; icon: string }) {
    return <TableRow label={label} icon={<Icon name={icon} />} trailing={<TableRowTrailingText text={value} />} />;
}

async function reloadWithConfirm(reason: string) {
    if (await confirm({ title: "Reload Discord?", message: reason, confirmText: "Reload" })) reloadApp();
}

function installTypeLabel(): string {
    if (loader.installType === "livecontainer") return "LiveContainer";
    if (loader.installType === "jailbreak" || loader.jailbroken) return "Jailbreak tweak";
    return "Injected IPA";
}

interface TelemetryStats {
    enabled: boolean;
    total: number;
    blocked: Record<string, number>;
}

/** Blocked-request counts from the tweak; null when its version doesn't block telemetry. */
function useTelemetryStats(): TelemetryStats | null | undefined {
    const [stats, setStats] = useState<TelemetryStats | null | undefined>(undefined);
    useEffect(() => {
        let active = true;
        const load = () => callNative<TelemetryStats>("telemetry.stats").then(value => active && setStats(value), () => active && setStats(null));
        void load();
        const timer = setInterval(load, 3000);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, []);
    return stats;
}

function telemetrySummary(stats: TelemetryStats | null | undefined, enabled: boolean): string {
    const what = "Stops Discord's analytics, Sentry crash reports and AppsFlyer/Firebase tracking at the network level, even in safe mode.";
    if (stats === null) return `${what} Needs a newer Distra tweak (reinstall the latest IPA).`;
    if (!enabled || !stats) return what;
    const top = Object.entries(stats.blocked).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => `${name} ${count}`).join(", ");
    return `${what} Blocked ${stats.total} request${stats.total === 1 ? "" : "s"} since launch${top ? ` (${top})` : ""}.`;
}

export default function General() {
    useProxy(settings);
    useProxy(loaderConfig);
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const [checking, setChecking] = useState(false);
    const telemetry = useTelemetryStats();

    useEffect(() => {
        void refreshOtaStatus();
        return onOtaChange(rerender);
    }, []);

    const otaStatus = getCachedOtaStatus();
    const otaEnabled = loaderConfig.ota?.enabled ?? true;
    const channel = otaChannel();

    const safeModeReason = loader.safeMode.reason === "crash-loop"
        ? `Discord failed to start ${loader.safeMode.failedBoots} times in a row, so plugins and icon packs were not loaded.`
        : "Plugins and icon packs are not loaded.";

    const bundleTag = loader.bundle.source === "ota"
        ? `${DISTRA_VERSION} (${DISTRA_COMMIT}, OTA)`
        : `${DISTRA_VERSION} (${DISTRA_COMMIT})`;

    async function handleCheckUpdates() {
        if (checking) return;
        setChecking(true);
        try {
            const result = await checkForOtaUpdate({ manual: true });
            if (result.state === "staged") {
                reloadWithConfirm(`Distra ${result.version} was verified and staged. Reload now to apply it.`);
            } else if (result.state === "up-to-date") {
                showToast(`Up to date (${result.version})`, findAssetId("CheckmarkLargeIcon"));
            } else if (result.state === "unavailable") {
                showToast(result.reason, findAssetId("CircleInformationIcon"));
            } else if (result.state === "error") {
                showToast(result.message, findAssetId("ic_warning_24px"));
            }
        } finally {
            setChecking(false);
        }
    }

    async function handleRevertOta() {
        const ok = await confirm({
            title: "Revert to embedded bundle?",
            message: "Deletes downloaded OTA JS updates and reloads with the bundle embedded in Distra.dylib.",
            confirmText: "Revert & reload",
            destructive: true,
        });
        if (!ok) return;
        await clearOtaUpdate();
        setTimeout(reloadApp, 300);
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 38 }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                {loader.safeMode.enabled && (
                    <TableRowGroup title="Safe Mode">
                        <TableRow label="Safe mode is active" subLabel={safeModeReason} icon={<Icon name="ic_warning_24px" />} />
                        <TableRow
                            label="Exit safe mode and reload"
                            icon={<Icon name="RetryIcon" />}
                            onPress={() => {
                                loaderConfig.safeMode = false;
                                // Give the debounced write a moment to land before reloading.
                                setTimeout(reloadApp, 500);
                            }}
                        />
                    </TableRowGroup>
                )}

                <TableRowGroup title="Info">
                    <InfoRow label="Distra" value={bundleTag} icon="ic_badge_staff" />
                    <InfoRow label="Loader" value={`${loader.name} ${loader.version}`} icon="SettingsIcon" />
                    <InfoRow label="Discord" value={`${loader.discord.version} (${loader.discord.build})`} icon="CircleInformationIcon" />
                    <InfoRow label="Install type" value={installTypeLabel()} icon="MobilePhoneIcon" />
                </TableRowGroup>

                {otaStatus && (
                    <TableRowGroup title="Updates">
                        <TableSwitchRow
                            label="Automatic JS updates"
                            subLabel="Pull signed JS bundle fixes without re-sideloading the IPA. Rolls back automatically if an update crashes on boot."
                            icon={<Icon name="DownloadIcon" />}
                            value={otaEnabled}
                            onValueChange={(enabled: boolean) => void (loaderConfig.ota = { channel, ...loaderConfig.ota, enabled })}
                        />
                        <TableRow
                            label="Update channel"
                            subLabel="Tap to switch between Stable releases and Beta main builds."
                            icon={<Icon name="BeakerIcon" />}
                            trailing={<TableRowTrailingText text={channel === "beta" ? "Beta" : "Stable"} />}
                            onPress={() => {
                                const next = channel === "beta" ? "stable" : "beta";
                                loaderConfig.ota = { enabled: otaEnabled, ...loaderConfig.ota, channel: next };
                            }}
                        />
                        <TableRow
                            label={checking ? "Checking for updates..." : "Check for updates"}
                            subLabel={`Embedded: ${otaStatus.embeddedVersion}${otaStatus.active ? ` | Active OTA: ${otaStatus.active.version}` : ""}`}
                            icon={<Icon name="RetryIcon" />}
                            onPress={handleCheckUpdates}
                        />
                        {otaStatus.pending && !(loader.bundle.source === "ota" && loader.bundle.pending && loader.bundle.version === otaStatus.pending.version) && (
                            <TableRow
                                label={`Reload to apply ${otaStatus.pending.version}`}
                                subLabel="Signed update is staged and ready."
                                icon={<Icon name="CheckmarkLargeIcon" />}
                                onPress={() => reloadWithConfirm(`Apply staged update ${otaStatus.pending!.version}?`)}
                            />
                        )}
                        {otaStatus.lastRollback && (
                            <TableRow
                                label={`Rolled back ${otaStatus.lastRollback.version}`}
                                subLabel={`Reason: ${otaStatus.lastRollback.reason}. Using the previous working bundle.`}
                                icon={<Icon name="WarningIcon" />}
                            />
                        )}
                        {(otaStatus.active || otaStatus.pending || loader.bundle.source === "ota") && (
                            <TableRow
                                label="Revert to embedded bundle"
                                subLabel="Clear downloaded OTA updates and use the bundle inside Distra.dylib."
                                icon={<Icon name="TrashIcon" />}
                                onPress={handleRevertOta}
                            />
                        )}
                    </TableRowGroup>
                )}

                <TableRowGroup title="Actions">
                    <TableRow
                        label="Reload Discord"
                        icon={<Icon name="RetryIcon" />}
                        onPress={() => reloadWithConfirm("Restarts Discord's JavaScript without closing the app.")}
                    />
                </TableRowGroup>

                <TableRowGroup title="Privacy">
                    <TableSwitchRow
                        label="Block telemetry"
                        subLabel={telemetrySummary(telemetry, loaderConfig.blockTelemetry ?? false)}
                        icon={<Icon name="EyeSlashIcon" />}
                        disabled={telemetry === null}
                        value={loaderConfig.blockTelemetry ?? false}
                        onValueChange={(value: boolean) => void (loaderConfig.blockTelemetry = value)}
                    />
                </TableRowGroup>

                <TableRowGroup title="Options">
                    <TableSwitchRow
                        label="Safe mode"
                        subLabel="Start without plugins or icon packs. Applies after reloading."
                        icon={<Icon name="ShieldIcon" />}
                        value={loaderConfig.safeMode}
                        onValueChange={(value: boolean) => {
                            loaderConfig.safeMode = value;
                            reloadWithConfirm(value ? "Safe mode turns on after a reload." : "Safe mode turns off after a reload.");
                        }}
                    />
                    <TableSwitchRow
                        label="Developer settings"
                        subLabel="Shows the Developer page."
                        icon={<Icon name="WrenchIcon" />}
                        value={settings.developerSettings}
                        onValueChange={(value: boolean) => void (settings.developerSettings = value)}
                    />
                </TableRowGroup>

                <Text variant="text-xs/medium" color="text-muted" style={{ textAlign: "center" }}>
                    Plugins run with full access to your Discord account. Only install plugins you trust.
                </Text>
            </Stack>
        </ScrollView>
    );
}
