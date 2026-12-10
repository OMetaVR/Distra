import { useEffect, useState } from "react";
import { Linking, ScrollView, View } from "react-native";

import { callNative } from "@/core/bridge";
import { loader } from "@/core/loader";
import { useProxy } from "@/core/storage";
import { findAssetId } from "@/lib/assets";
import { Stack, TableRow, TableRowGroup, TableRowTrailingText, TableSwitchRow, Text, TextInput } from "@/ui/components";
import { showToast } from "@/ui/toasts";

import { barkConfigured, sendToBark } from "./bark";
import { deliver } from "./index";
import { DEFAULT_URL_TEMPLATE, settings } from "./settings";

const Icon = ({ name }: { name: string }) => <TableRow.Icon source={findAssetId(name)} />;

type Status = { authorization: string } | "unsupported" | undefined;

function useNotificationStatus(): [Status, () => void] {
    const [status, setStatus] = useState<Status>(undefined);
    const refresh = () => void callNative<{ authorization: string }>("notify.status").then(setStatus, () => setStatus("unsupported"));
    useEffect(refresh, []);
    return [status, refresh];
}

const STATUS_TEXT: Record<string, string> = {
    authorized: "Allowed",
    provisional: "Allowed quietly",
    ephemeral: "Allowed",
    denied: "Turned off in iOS Settings",
    notDetermined: "Not asked yet",
};

function Field({ label, value, placeholder, onChange, secure }: { label: string; value: string; placeholder?: string; onChange: (value: string) => void; secure?: boolean }) {
    return (
        <View style={{ gap: 6 }}>
            <Text variant="text-sm/semibold" color="text-muted">{label}</Text>
            <TextInput defaultValue={value} placeholder={placeholder} onChange={onChange} autoCapitalize="none" autoCorrect={false} secureTextEntry={secure} />
        </View>
    );
}

export default function SettingsPage() {
    useProxy(settings);
    const [status, refresh] = useNotificationStatus();
    const unsupported = status === "unsupported";
    const authorization = typeof status === "object" ? status.authorization : undefined;

    async function allow() {
        if (authorization === "denied") return void Linking.openURL("app-settings:");
        await callNative("notify.request").catch(() => { });
        refresh();
    }

    function testLocal() {
        showToast("Leave Discord now; the test arrives in 5 seconds");
        setTimeout(() => void deliver({ title: "Distra", body: "Test notification. Tapping it opens your DMs." }, "", null, `test-${Date.now()}`), 5000);
    }

    async function testBark() {
        try {
            await sendToBark({ title: "Distra", body: "Bark works. Tapping this opens Discord.", url: "discord://" });
            showToast("Sent to Bark");
        } catch (e) {
            showToast(`Bark: ${String((e as Error)?.message ?? e)}`);
        }
    }

    return (
        <ScrollView contentContainerStyle={{ paddingBottom: 38 }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                <TableRowGroup title="iOS notifications">
                    <TableRow
                        label="Permission"
                        subLabel={unsupported ? "Needs a newer Distra tweak: reinstall the latest Distra IPA." : undefined}
                        icon={<Icon name="BellIcon" />}
                        trailing={<TableRowTrailingText text={unsupported ? "Unavailable" : STATUS_TEXT[authorization ?? ""] ?? "..."} />}
                        onPress={!unsupported && authorization !== "authorized" ? allow : undefined}
                    />
                    <TableSwitchRow
                        label="Notify while Discord is in the background"
                        subLabel="DMs and mentions, following your Discord notification settings."
                        icon={<Icon name="ChatIcon" />}
                        disabled={unsupported}
                        value={settings.local}
                        onValueChange={(value: boolean) => void (settings.local = value)}
                    />
                    <TableSwitchRow
                        label="Background grace"
                        subLabel="Keeps listening for about 30 seconds after you leave Discord. After that iOS suspends it until you open it again."
                        icon={<Icon name="ClockIcon" />}
                        disabled={unsupported}
                        value={settings.backgroundGrace}
                        onValueChange={(value: boolean) => {
                            settings.backgroundGrace = value;
                            callNative("notify.backgroundGrace", value).catch(() => { });
                        }}
                    />
                    <TableSwitchRow
                        label="Show message text"
                        subLabel="Off: notifications only say who wrote."
                        icon={<Icon name="EyeIcon" />}
                        value={settings.showContent}
                        onValueChange={(value: boolean) => void (settings.showContent = value)}
                    />
                    <TableRow label="Send a test notification" icon={<Icon name="SendMessageIcon" />} disabled={unsupported} onPress={testLocal} />
                </TableRowGroup>

                <TableRowGroup title="Bark">
                    <TableSwitchRow
                        label="Deliver through Bark"
                        subLabel="Bark is a free App Store app with real push notifications. Install it, copy your device key from it, and paste it below."
                        icon={<Icon name="BellIcon" />}
                        value={settings.bark.enabled}
                        onValueChange={(value: boolean) => void (settings.bark.enabled = value)}
                    />
                    <TableSwitchRow
                        label="Only through Bark"
                        subLabel={loader.installType === "livecontainer" ? "Recommended in LiveContainer, where Discord can't always post notifications itself." : "Skip the iOS notification when Bark is set up."}
                        icon={<Icon name="ArrowAngleRightUpIcon" />}
                        disabled={!settings.bark.enabled}
                        value={settings.bark.replaceLocal}
                        onValueChange={(value: boolean) => void (settings.bark.replaceLocal = value)}
                    />
                </TableRowGroup>

                {settings.bark.enabled ? (
                    <Stack spacing={12}>
                        <Field label="Device key" value={settings.bark.deviceKey} placeholder="From the Bark app" secure onChange={value => void (settings.bark.deviceKey = value)} />
                        <Field label="Server" value={settings.bark.server} placeholder="https://api.day.app" onChange={value => void (settings.bark.server = value)} />
                        <Field label="Open when tapped" value={settings.bark.urlTemplate} placeholder={DEFAULT_URL_TEMPLATE} onChange={value => void (settings.bark.urlTemplate = value)} />
                        <TableRowGroup>
                            <TableRow label="Send a test to Bark" icon={<Icon name="SendMessageIcon" />} disabled={!barkConfigured()} onPress={testBark} />
                        </TableRowGroup>
                    </Stack>
                ) : null}

                <Text variant="text-sm/medium" color="text-muted">
                    iOS suspends sideloaded Discord shortly after it leaves the screen, and nothing in the app can run after that. For
                    notifications while it's closed, run the Bark relay from Distra's repository (tools/bark-relay) on a computer or server
                    that stays on. It watches your DMs and mentions and sends them to Bark. "{"{guild}"}", "{"{channel}"}" and
                    "{"{message}"}" in the tap link are filled in.
                </Text>
            </Stack>
        </ScrollView>
    );
}
