// Fake Nitro's sending side: emoji and stickers you can't use without Nitro are unlocked in the
// pickers and sent as image links (what Freemoji and FreeStickers did, and Equicord's FakeNitro does
// on desktop). Those links show as real emoji and stickers for anyone running Fake Nitro (./index.tsx)
// or Equicord's FakeNitro, and as small images for everyone else.
//
//  - Discord's Nitro checks (canUseEmojisEverywhere, canUseAnimatedEmojis, the sticker one) say yes,
//    so the pickers stop showing locks.
//  - sendMessage rewrites `<:name:id>` for emoji you can't really use into a link before it leaves
//    (Discord 354 sends attachments through sendMessage too).
//  - sendStickers sends each locked sticker as a link message instead.
//  - Stream quality (was the StreamQuality plugin): canStreamQuality / canUseHighVideoUploadQuality say yes.
//  - App icons (was Freecons): Discord's premium app icons are listed as free.
// People with Nitro are left alone unless they ask for it ("Even with Nitro").

import { Logger } from "@/lib/logger";
import type { Patcher } from "@/lib/patcher";
import { findByProps, findByStoreName } from "@/metro";

const logger = new Logger("FakeNitro");

export interface UnlockSettings {
    unlockEmojis: boolean;
    unlockStickers: boolean;
    /** Send fakes even when you have Nitro. */
    evenWithNitro: boolean;
    /** Send `[name](url)` (a short link) instead of the bare URL. */
    hyperlink: boolean;
    emojiSize: number;
    stickerSize: number;
    unlockStreamQuality: boolean;
    unlockAppIcons: boolean;
}

const hasNitro = () => findByStoreName("UserStore")?.getCurrentUser?.()?.premiumType != null;
const EMOJI = /<(a?):(\w+):(\d+)>/g;

/** Whether you can send this custom emoji for real in the current server. */
function usable(id: string, animated: boolean, settings: UnlockSettings) {
    if (hasNitro() && !settings.evenWithNitro) return true;
    const emoji = findByStoreName("EmojiStore")?.getCustomEmojiById?.(id);
    if (!emoji) return false; // From a server you're not in.
    return !animated && !emoji.animated && emoji.guildId === findByStoreName("SelectedGuildStore")?.getGuildId?.();
}

export function emojiUrl(id: string, name: string, animated: boolean, size: number) {
    return `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=${size}&quality=lossless&name=${encodeURIComponent(name)}${animated ? "&animated=true" : ""}`;
}

/** Rewrites the emoji in an outgoing message that would need Nitro. */
export function rewriteEmojis(message: any, settings: UnlockSettings) {
    if (typeof message?.content !== "string" || !message.content.includes("<")) return;
    let changed = false;
    message.content = message.content.replace(EMOJI, (whole: string, a: string, name: string, id: string) => {
        if (usable(id, a === "a", settings)) return whole;
        changed = true;
        const url = emojiUrl(id, name, a === "a" || !!findByStoreName("EmojiStore")?.getCustomEmojiById?.(id)?.animated, settings.emojiSize);
        return settings.hyperlink ? `[${name}](${url})` : url;
    });
    // Discord refuses messages it thinks contain emoji you can't use.
    if (changed && Array.isArray(message.invalidEmojis)) message.invalidEmojis = [];
}

export function stickerUrl(sticker: any, size: number) {
    // Lottie (3) has no image; APNG (2) goes as its first frame.
    return `https://media.discordapp.net/stickers/${sticker.id}.${sticker.format_type === 4 ? "gif" : "png"}?size=${size}`;
}

function stickerUsable(sticker: any, channelId: string, settings: UnlockSettings) {
    if (sticker.available === false) return false; // The server lost the boost level for it.
    if (!sticker.guild_id) return true; // Discord's own stickers.
    if (hasNitro() && !settings.evenWithNitro) return true;
    return sticker.guild_id === findByStoreName("ChannelStore")?.getChannel?.(channelId)?.guild_id;
}

export function patchUnlock(patcher: Patcher, settings: () => UnlockSettings) {
    const nitro = findByProps("canUseEmojisEverywhere", "canUseAnimatedEmojis");
    const messages = findByProps("sendMessage", "receiveMessage");
    const stickerUtils = findByProps("getStickerSendability", "isSendableSticker");
    if (!nitro || !messages) return logger.warn("Nitro checks or sendMessage not found; emoji and stickers stay locked");

    const unlock = (kind: "emojis" | "stickers") => (args: any[], original: (...a: any[]) => any) =>
        (kind === "emojis" ? settings().unlockEmojis : settings().unlockStickers) ? true : original(...args);
    patcher.instead("canUseEmojisEverywhere", nitro, unlock("emojis"));
    patcher.instead("canUseAnimatedEmojis", nitro, unlock("emojis"));
    const stickerCheck = typeof nitro.canUseCustomStickersEverywhere === "function" ? "canUseCustomStickersEverywhere" : "canUseStickersEverywhere";
    if (typeof nitro[stickerCheck] === "function") patcher.instead(stickerCheck, nitro, unlock("stickers"));
    if (stickerUtils) {
        const sendable = stickerUtils.StickerSendability?.SENDABLE ?? 0;
        patcher.instead("getStickerSendability", stickerUtils, (args, original) => settings().unlockStickers ? sendable : original(...args));
        patcher.instead("isSendableSticker", stickerUtils, (args, original) => settings().unlockStickers || original(...args));
    }

    // Stream quality: 1080p/60 and source quality presets.
    const video = findByProps("canStreamQuality", "canUseHighVideoUploadQuality");
    if (video) {
        patcher.instead("canStreamQuality", video, (args, original) => settings().unlockStreamQuality || original(...args));
        patcher.instead("canUseHighVideoUploadQuality", video, (args, original) => settings().unlockStreamQuality || original(...args));
    }

    // App icons: copies with isPremium off, and every icon counted as free.
    const icons = findByProps("getOfficialAlternateIcons", "getIcons");
    const iconIds = findByProps("FreemiumAppIconIds", "MasterAppIconIds");
    const free = (list: any) => settings().unlockAppIcons && Array.isArray(list) ? list.map(icon => ({ ...icon, isPremium: false })) : list;
    if (icons) {
        patcher.after("getIcons", icons, (_args, list) => free(list));
        patcher.after("getOfficialAlternateIcons", icons, (_args, list) => free(list));
        patcher.after("getIconById", icons, (_args, icon) => settings().unlockAppIcons && icon ? { ...icon, isPremium: false } : icon);
    }
    if (iconIds) {
        const freemium = iconIds.FreemiumAppIconIds;
        try {
            Object.defineProperty(iconIds, "FreemiumAppIconIds", {
                configurable: true,
                enumerable: true,
                get: () => settings().unlockAppIcons ? iconIds.MasterAppIconIds : freemium,
            });
            patcher.addCleanup(() => Object.defineProperty(iconIds, "FreemiumAppIconIds", { value: freemium, writable: true, configurable: true, enumerable: true }));
        } catch (e) {
            logger.warn("Couldn't unlock app icons", e);
        }
    }

    // sendMessage(channelId, message, ...)
    patcher.before("sendMessage", messages, args => {
        if (settings().unlockEmojis) rewriteEmojis(args[1], settings());
    });

    // sendStickers(channelId, stickerIds, content?, options?)
    if (typeof messages.sendStickers === "function") {
        patcher.instead("sendStickers", messages, (args, original) => {
            const [channelId, stickerIds, , extra] = args;
            const store = findByStoreName("StickersStore");
            const stickers = (Array.isArray(stickerIds) ? stickerIds : []).map((id: string) => store?.getStickerById?.(id)).filter(Boolean);
            const locked = settings().unlockStickers ? stickers.filter((s: any) => !stickerUsable(s, channelId, settings())) : [];
            if (!locked.length) return original(...args);
            for (const sticker of locked) {
                const url = stickerUrl(sticker, settings().stickerSize);
                messages.sendMessage(channelId, { content: settings().hyperlink && sticker.name ? `[${sticker.name}](${url})` : url, invalidEmojis: [], validNonShortcutEmojis: [] }, null, extra);
            }
            // Real ones among them still go as stickers.
            const rest = stickers.filter((s: any) => !locked.includes(s)).map((s: any) => s.id);
            if (rest.length) return original(channelId, rest, ...args.slice(2));
        });
    }
}
