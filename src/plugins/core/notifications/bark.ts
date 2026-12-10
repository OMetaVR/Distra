// Bark (https://github.com/Finb/Bark): an App Store app with real push notifications, so it can
// notify even when Discord is suspended (free certificates, LiveContainer). Distra sends to it from
// the phone while Discord runs; tools/bark-relay covers the time Discord is suspended.

import { settings } from "./settings";

export interface BarkMessage {
    title: string;
    subtitle?: string;
    body: string;
    url?: string;
    icon?: string;
}

export const barkConfigured = () => settings.bark.enabled && !!settings.bark.deviceKey.trim() && !!settings.bark.server.trim();

export async function sendToBark(message: BarkMessage, { deviceKey = settings.bark.deviceKey, server = settings.bark.server } = {}) {
    const response = await fetch(`${server.trim().replace(/\/+$/, "")}/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
            device_key: deviceKey.trim(),
            title: message.title,
            subtitle: message.subtitle,
            body: message.body || " ",
            url: message.url,
            icon: message.icon,
            group: settings.bark.group || "Discord",
        }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || (result && result.code !== 200)) throw new Error(result?.message ?? `Bark answered ${response.status}`);
}

/** The tap URL for a channel, from the template. */
export function channelUrl(guildId: string | null | undefined, channelId: string, messageId?: string) {
    return (settings.bark.urlTemplate || "discord://-/channels/{guild}/{channel}")
        .replaceAll("{guild}", guildId ?? "@me")
        .replaceAll("{channel}", channelId)
        .replaceAll("{message}", messageId ?? "");
}
