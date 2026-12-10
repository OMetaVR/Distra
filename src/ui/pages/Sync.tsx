import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { useProxy } from "@/core/storage";
import { findAssetId } from "@/lib/assets";
import { Stack, TableRadioGroup, TableRadioRow, TableRow, TableRowGroup, TableSwitchRow, Text, TextInput } from "@/ui/components";
import { showToast } from "@/ui/toasts";

import { currentBackend } from "@/lib/sync/backends";
import { rewatch, syncNow } from "@/lib/sync";
import { SECTIONS } from "@/lib/sync/sections";
import { loadSettings, settings } from "@/lib/sync/settings";

const Icon = ({ name }: { name: string }) => <TableRow.Icon source={findAssetId(name)} />;

function Field({ label, value, placeholder, onChange, secure }: { label: string; value: string; placeholder?: string; onChange: (value: string) => void; secure?: boolean }) {
    return (
        <View style={{ gap: 6 }}>
            <Text variant="text-sm/semibold" color="text-muted">{label}</Text>
            <TextInput defaultValue={value} placeholder={placeholder} onChange={onChange} autoCapitalize="none" autoCorrect={false} secureTextEntry={secure} />
        </View>
    );
}

function ago(ms: number) {
    if (!ms) return "never";
    const seconds = Math.round((Date.now() - ms) / 1000);
    if (seconds < 60) return "just now";
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    return new Date(ms).toLocaleString();
}

export default function SyncPage() {
    const [loaded, setLoaded] = useState(false);
    useEffect(() => void loadSettings().then(() => setLoaded(true)), []);
    return loaded ? <SyncSettings /> : null;
}

function SyncSettings() {
    useProxy(settings);
    const [busy, setBusy] = useState(false);

    async function run() {
        setBusy(true);
        try {
            showToast(`Synced: ${await syncNow()}`);
        } catch (e) {
            showToast(`Sync failed: ${String((e as Error)?.message ?? e)}`);
        } finally {
            setBusy(false);
        }
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 38 }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                <TableRadioGroup title="Sync through" value={settings.backend} onChange={(value: any) => {
                    settings.backend = value;
                    rewatch();
                }}>
                    <TableRadioRow label="Off" value="none" />
                    <TableRadioRow label="GitHub Gist" subLabel="A private gist on your GitHub account (token with the gist scope)" value="gist" />
                    <TableRadioRow label="Your own server" subLabel="GET and PUT of one JSON file, with an optional bearer token" value="endpoint" />
                </TableRadioGroup>

                {settings.backend === "gist" ? (
                    <Stack spacing={12}>
                        <Field label="GitHub token" value={settings.gist.token} placeholder="ghp_... (gist scope)" secure onChange={value => {
                            settings.gist.token = value;
                            rewatch();
                        }} />
                        <Field label="Gist ID" value={settings.gist.id} placeholder="Empty: created on the first sync" onChange={value => void (settings.gist.id = value.trim())} />
                    </Stack>
                ) : null}
                {settings.backend === "endpoint" ? (
                    <Stack spacing={12}>
                        <Field label="URL" value={settings.endpoint.url} placeholder="https://example.com/distra-sync.json" onChange={value => {
                            settings.endpoint.url = value;
                            rewatch();
                        }} />
                        <Field label="Bearer token" value={settings.endpoint.token} placeholder="Optional" secure onChange={value => void (settings.endpoint.token = value)} />
                    </Stack>
                ) : null}

                <TableRowGroup title="What to sync">
                    {SECTIONS.map(section => (
                        <TableSwitchRow
                            key={section.id}
                            label={section.label}
                            subLabel={section.description}
                            value={settings.enabled[section.id] !== false}
                            onValueChange={(value: boolean) => {
                                settings.enabled[section.id] = value;
                                rewatch();
                            }}
                        />
                    ))}
                </TableRowGroup>

                <TableRowGroup title="Status">
                    <TableRow
                        label={busy ? "Syncing..." : "Sync now"}
                        subLabel={settings.lastError ? `Last attempt failed: ${settings.lastError}` : `Last synced ${ago(settings.lastSync)}`}
                        icon={<Icon name="RetryIcon" />}
                        disabled={busy || !currentBackend()}
                        onPress={run}
                    />
                </TableRowGroup>

                <Text variant="text-sm/medium" color="text-muted">
                    Each list keeps the side that changed it last. Use the same gist or URL in Distra Desktop (Settings, Cloud, Distra Sync) to
                    share these with your computer. Changes made on two devices before either syncs keep only the newest one. Turning
                    a list off here doesn't remove it from the other devices.
                </Text>
            </Stack>
        </ScrollView>
    );
}
