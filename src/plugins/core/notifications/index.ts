// Notifications: DMs and mentions as iOS notifications on sideloads, which get no push
// notifications (free certificates, LiveContainer). Discord's own rules decide what notifies
// (NotificationTextUtils.shouldNotify: mutes, @everyone suppression, per-channel settings), and its
// own formatter builds the text, so this matches what Discord's push notifications would say.
//
// Delivery: a local notification through the tweak (DSTNotifications.m), and/or Bark. Only while
// Discord's JS runs: in the foreground Discord shows its own in-app banners, and iOS suspends it
// shortly after it leaves the screen (about 30 seconds with "background grace"). For notifications
// while it's suspended, see tools/bark-relay.

import { callNative } from "@/core/bridge";
import { Logger } from "@/lib/logger";
import { findByFilePath, findByProps, findByStoreName } from "@/metro";
import { ReactNative } from "@/metro/common";

import { definePlugin } from "../types";
import { barkConfigured, channelUrl, sendToBark } from "./bark";
import { loadSettings, settings } from "./settings";
import SettingsPage from "./SettingsPage";

const logger = new Logger("Notifications");
let unsubscribe: (() => void) | undefined;
const recent = new Set<string>();

const textUtils = () => findByFilePath("modules/notifications/NotificationTextUtils.tsx");

let forceBackground = false;
function inBackground() {
    return forceBackground || ReactNative.AppState.currentState !== "active";
}

/** For testing from devtools: treat Discord as backgrounded. */
export const setForceBackground = (value: boolean) => void (forceBackground = value);

interface Built {
    title: string;
    body: string;
    icon?: string;
}

function build(channel: any, message: any, record: any): Built {
    // The formatter wants Discord's records (a User, a Message), not the raw gateway objects.
    const author = findByStoreName("UserStore")?.getUser?.(message.author?.id) ?? message.author;
    try {
        const made = textUtils()?.makeTextChatNotification?.(channel, record ?? message, author);
        if (made?.title) return { title: String(made.title), body: String(made.body ?? ""), icon: typeof made.icon === "string" ? made.icon : undefined };
    } catch (e) {
        logger.warn("Discord's notification formatter failed; using a plain one", e);
    }
    const name = author?.global_name ?? author?.globalName ?? author?.username ?? "Someone";
    return { title: name, body: message.content || (message.attachments?.length ? "Sent an attachment" : "New message") };
}

export async function deliver(built: Built, channelId: string, guildId: string | null | undefined, messageId: string) {
    const body = settings.showContent ? built.body : "New message";
    const url = channelUrl(guildId, channelId, messageId);
    const tasks: Promise<unknown>[] = [];
    if (settings.local && !(settings.bark.replaceLocal && barkConfigured())) {
        const link = channelId ? `discord://-/channels/${guildId ?? "@me"}/${channelId}` : "discord://-/channels/@me";
        tasks.push(callNative("notify.post", { id: messageId, title: built.title, body, thread: channelId || "distra", url: link }));
    }
    if (barkConfigured()) tasks.push(sendToBark({ title: built.title, body, url, icon: built.icon }));
    const results = await Promise.allSettled(tasks);
    for (const result of results) if (result.status === "rejected") logger.warn("Delivering a notification failed", result.reason);
}

function onMessage(action: any) {
    const message = action?.message;
    if (!message?.id || !inBackground() || action.optimistic || action.isPushNotification) return;
    if (!settings.local && !barkConfigured()) return;
    const channelId = action.channelId ?? message.channel_id;
    if (!channelId || recent.has(message.id)) return;
    const me = findByStoreName("UserStore")?.getCurrentUser?.();
    if (!me || message.author?.id === me.id) return;

    let notify = false;
    try {
        notify = !!textUtils()?.shouldNotify?.(message, channelId);
    } catch (e) {
        logger.warn("shouldNotify failed", e);
    }
    if (!notify) return;
    recent.add(message.id);
    if (recent.size > 200) recent.delete(recent.values().next().value!);

    // After the stores have the message (record form for the formatter).
    setTimeout(() => {
        const channel = findByStoreName("ChannelStore")?.getChannel?.(channelId);
        const record = findByStoreName("MessageStore")?.getMessage?.(channelId, message.id);
        void deliver(build(channel, message, record), channelId, channel?.guild_id ?? message.guild_id, message.id);
    }, 0);
}

export default definePlugin({
    id: "distra:notifications",
    manifest: {
        name: "Notifications",
        description: "DMs and mentions as iOS notifications on sideloaded Discord (no push on free certificates or LiveContainer), with optional Bark delivery.",
        authors: [{ name: "Distra" }],
        version: "1.0.0",
    },
    async start() {
        await loadSettings();
        const dispatcher = findByProps("_interceptors", "dispatch");
        dispatcher.subscribe("MESSAGE_CREATE", onMessage);
        unsubscribe = () => dispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
        callNative("notify.backgroundGrace", settings.backgroundGrace).catch(() => { });
    },
    stop() {
        unsubscribe?.();
        callNative("notify.backgroundGrace", false).catch(() => { });
    },
    SettingsComponent: SettingsPage,
    api: { deliver, handleMessage: onMessage, setForceBackground },
});
