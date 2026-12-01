import React from "react";
import { View, Text, Pressable, Image, StyleSheet } from "react-native";
import { getAssetIDByName } from "@vendetta/ui/assets";
import { findByProps, findByStoreName } from "@vendetta/metro";

import { ICON, RADIUS } from "../utils/metrics";
import { Themes, useTokenColor } from "../utils/theme";

// Discord's Favorites "server" (a virtual guild holding the channels you favourited), which newer
// Discord versions show under the DMs button in the server rail. Found by file path through Distra's
// Bunny API, as hideGuildsBar does; Discord versions without Favorites have none of these modules.
const byPath = (path: string) => (globalThis as any).bunny?.metro?.findByFilePath?.(path, false);
const Constants = byPath("modules/favorites/FavoritesConstants.tsx");
const Visibility = byPath("modules/favorites/hooks/useIsFavoritesGuildVisible.tsx");
const Unreads = byPath("modules/favorites/hooks/useFavoritesGuildUnreads.tsx");
const ActionSheet = byPath("modules/favorites/native/openFavoritesGuildActionSheet.tsx");
const FAVORITES_GUILD_ID: string | undefined = Constants?.FAVORITES_GUILD_RECORD?.id ?? Constants?.FAVORITES_RAW_GUILD_ID;

const StarIcon = getAssetIDByName("StarIcon");
const Haptic = findByProps("triggerHapticFeedback", "HapticFeedbackTypes");
const Routing = findByProps("transitionToGuild", "transitionTo");
const Flux = findByProps("useStateFromStores");
const NavContext = findByProps("getGuildId");
const FavoriteStore = findByStoreName("FavoriteStore");

const EMPTY_CHANNELS = {};

/** Whether Discord has Favorites and shows it (Discord's own Appearance setting can hide it). */
export function useFavoritesVisible(): boolean {
    if (!FAVORITES_GUILD_ID || typeof Visibility?.default !== "function") return false;
    try {
        return !!Visibility.default();
    } catch {
        return false;
    }
}

function useFavoritesBadge(): { badge: number; unread: boolean } {
    const channels = FavoriteStore
        ? Flux?.useStateFromStores?.([FavoriteStore], () => FavoriteStore.getFavoriteChannels?.()) ?? EMPTY_CHANNELS
        : EMPTY_CHANNELS;
    if (typeof Unreads?.default !== "function") return { badge: 0, unread: false };
    try {
        const result = Unreads.default(channels);
        return { badge: result?.badge ?? 0, unread: !!result?.unread };
    } catch {
        return { badge: 0, unread: false };
    }
}

function openFavorites() {
    Haptic?.triggerHapticFeedback?.(Haptic.HapticFeedbackTypes.SOFT);
    Routing?.transitionToGuild?.(FAVORITES_GUILD_ID, null);
}

function openFavoritesMenu() {
    if (typeof ActionSheet?.default !== "function") return;
    Haptic?.triggerHapticFeedback?.(Haptic.HapticFeedbackTypes.IMPACT_MEDIUM);
    ActionSheet.default();
}

export default function FavoritesTile() {
    const selected = Flux?.useStateFromStores?.([NavContext], () => NavContext?.getGuildId?.() === FAVORITES_GUILD_ID) ?? false;
    const { badge, unread } = useFavoritesBadge();
    const bg = useTokenColor(selected ? Themes?.colors?.BACKGROUND_BRAND : Themes?.colors?.MOBILE_GUILDBAR_ICON_BACKGROUND_DEFAULT);
    const tint = useTokenColor(selected ? Themes?.colors?.WHITE : Themes?.colors?.MOBILE_GUILDBAR_ICON_DEFAULT);

    return (
        <Pressable
            onPress={openFavorites}
            onLongPress={openFavoritesMenu}
            style={st.outer}
            accessibilityRole="button"
            accessibilityLabel="Favorites"
        >
            <View style={[st.icon, { backgroundColor: bg }]}>
                <Image source={StarIcon} style={{ width: 24, height: 24, tintColor: tint }} />
            </View>
            {badge > 0 ? (
                <View style={bd.outline}>
                    <View style={bd.badge}>
                        <Text style={bd.text}>{badge > 99 ? "99+" : String(badge)}</Text>
                    </View>
                </View>
            ) : unread ? (
                <View style={bd.dotOutline}>
                    <View style={bd.dot} />
                </View>
            ) : null}
        </Pressable>
    );
}

const st = StyleSheet.create({
    outer: { width: ICON, height: ICON },
    icon: { width: ICON, height: ICON, borderRadius: RADIUS, alignItems: "center", justifyContent: "center" },
});

const bd = StyleSheet.create({
    outline: {
        position: "absolute",
        bottom: -3,
        right: -3,
        padding: 2,
        borderRadius: 999,
        backgroundColor: "#1a1a2e",
        alignItems: "center",
        justifyContent: "center",
    },
    badge: {
        minWidth: 19,
        height: 19,
        borderRadius: 999,
        backgroundColor: "#ed4245",
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 5,
    },
    text: {
        color: "#fff",
        fontSize: 10,
        fontWeight: "700",
        lineHeight: 19,
    },
    dotOutline: {
        position: "absolute",
        bottom: -2,
        right: -2,
        width: 14,
        height: 14,
        borderRadius: 7,
        backgroundColor: "#1a1a2e",
        alignItems: "center",
        justifyContent: "center",
    },
    dot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: "#ed4245",
    },
});
