// Distra custom badges: loads the shared Distra badges.json used by Distra Desktop
// and injects them into Discord's profile badge list (useBadges + getProfileBadgeIconUrl).

import { Logger } from "@/lib/logger";
import { corePatcher } from "@/lib/patcher";
import { findByName, findByProps } from "@/metro";

const logger = new Logger("DistraBadges");

const BADGES_URL = "https://raw.githubusercontent.com/Distra-client/Distra-Desktop/main/badges.json";
const PREFIX = "distra-badge-";

export interface DistraBadgeEntry {
    tooltip: string;
    badge: string;
}

const DEFAULT_BADGES: Record<string, DistraBadgeEntry[]> = {
    "297075664530440192": [
        {
            tooltip: "Distra Developer",
            badge: "https://raw.githubusercontent.com/Distra-client/Distra-Desktop/main/browser/distra2.png",
        },
    ],
};

let badgesMap: Record<string, DistraBadgeEntry[]> = { ...DEFAULT_BADGES };
let installed = false;

export function getDistraBadges(userId: string | undefined): DistraBadgeEntry[] {
    if (!userId) return [];
    const list = badgesMap[userId];
    return Array.isArray(list) ? list : [];
}

export async function refreshDistraBadges(): Promise<void> {
    try {
        const res = await fetch(`${BADGES_URL}?t=${Date.now()}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data && typeof data === "object" && !Array.isArray(data)) {
            badgesMap = data as Record<string, DistraBadgeEntry[]>;
        }
    } catch (e) {
        logger.debug("Could not fetch remote Distra badges; using defaults", e);
    }
}

export function initDistraBadges(): void {
    if (installed) return;
    installed = true;

    void refreshDistraBadges();

    const useBadges = findByName("useBadges", false);
    const badgeUtils = findByProps("getProfileBadgeIconUrl");
    if (!useBadges?.default || !badgeUtils) {
        logger.warn("Profile badges modules not found; Distra badges won't show on profiles");
        return;
    }

    corePatcher.after("default", useBadges, ([user], badges) => {
        if (!Array.isArray(badges)) return;
        const entries = getDistraBadges(user?.userId);
        if (!entries.length) return;

        const mapped = entries
            .filter(entry => typeof entry?.badge === "string" && entry.badge.length > 0)
            .map((entry, idx) => ({
                id: `${PREFIX}${user.userId}-${idx}`,
                description: entry.tooltip || "Distra",
                icon: entry.badge,
            }))
            .filter(badge => !badges.some(existing => existing?.id === badge.id));

        return mapped.length ? [...mapped, ...badges] : undefined;
    });

    corePatcher.instead("getProfileBadgeIconUrl", badgeUtils, ([badge], original) =>
        typeof badge?.id === "string" && badge.id.startsWith(PREFIX) ? badge.icon : original(badge));
}
