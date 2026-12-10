import { loader } from "@/core/loader";
import { createFileStorage } from "@/core/storage";

export interface NotificationSettings {
    /** Post an iOS notification for DMs and mentions while Discord is in the background. */
    local: boolean;
    /** Ask iOS for the extra ~30 seconds of background time after leaving Discord. */
    backgroundGrace: boolean;
    /** Show the message text (off: "New message" only). */
    showContent: boolean;
    bark: {
        /** Also (or, with `replaceLocal`, instead) deliver through Bark. */
        enabled: boolean;
        /** LiveContainer guests can't always post notifications themselves: send only to Bark. */
        replaceLocal: boolean;
        server: string;
        deviceKey: string;
        /** Opened when the notification is tapped. {guild} is "@me" for DMs. */
        urlTemplate: string;
        group: string;
    };
}

export const DEFAULT_URL_TEMPLATE = "discord://-/channels/{guild}/{channel}";

export const defaults: NotificationSettings = {
    local: true,
    backgroundGrace: true,
    showContent: true,
    bark: {
        enabled: false,
        replaceLocal: loader.installType === "livecontainer",
        server: "https://api.day.app",
        deviceKey: "",
        urlTemplate: DEFAULT_URL_TEMPLATE,
        group: "Discord",
    },
};

export let settings: NotificationSettings = JSON.parse(JSON.stringify(defaults));

export async function loadSettings() {
    settings = await createFileStorage<NotificationSettings>("plugins/data/core-notifications.json", defaults);
    // Nested defaults for keys added later.
    settings.bark = { ...defaults.bark, ...settings.bark };
}
