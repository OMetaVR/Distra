import { createElement } from "react";
import { Image } from "react-native";

import { lazyDestructure } from "@/lib/lazy";
import { findByProps } from "@/metro";
import { toasts } from "@/metro/common";
import { resolveSemanticColor, semanticColors } from "@/ui/color";

const { uuid4 } = lazyDestructure(() => findByProps("uuid4"));

const ICON_SIZES: Record<string, number> = { xxs: 12, xs: 16, sm: 18, md: 24, lg: 32 };

/** Discord 354 toasts take an icon component; Distra (and plugins) pass an asset id or `{ uri }`. */
const iconComponents = new Map<number | string, React.ComponentType<any>>();
function iconComponent(asset: number) {
    let Icon = iconComponents.get(asset);
    if (!Icon) {
        Icon = ({ size, color }: { size?: number | string; color?: unknown }) => {
            const px = typeof size === "number" ? size : ICON_SIZES[size as string] ?? 18;
            const tint = typeof color === "string" ? color : resolveSemanticColor(color ?? semanticColors.INTERACTIVE_NORMAL);
            return createElement(Image, { source: asset, style: { width: px, height: px, tintColor: tint } });
        };
        iconComponents.set(asset, Icon);
    }
    return Icon;
}

function uriIconComponent(uri: string) {
    let Icon = iconComponents.get(uri);
    if (!Icon) {
        Icon = ({ size }: { size?: number | string }) => {
            const px = typeof size === "number" ? size : ICON_SIZES[size as string] ?? 18;
            return createElement(Image, { source: { uri }, style: { width: px, height: px }, resizeMode: "contain" });
        };
        iconComponents.set(uri, Icon);
    }
    return Icon;
}

const usesKeyArgument = () => toasts.open.length >= 2;

/** Discord 354's toast options for text and an icon (asset id, `{ uri }` source or icon component). */
function toastOptions(text: string, icon?: unknown) {
    if (typeof icon === "function" || (icon && typeof icon === "object" && "$$typeof" in icon)) return { text, icon };
    if (typeof icon === "number") return { text, icon: iconComponent(icon) };
    if (icon && typeof icon === "object" && typeof (icon as any).uri === "string" && (icon as any).uri) {
        return { text, icon: uriIconComponent((icon as any).uri) };
    }
    return { text };
}

/**
 * Shows a Discord toast. `icon` is an asset id from `findAssetId`, a `{ uri }` image source, or
 * an icon component. Pass `key` to replace an earlier toast with the same key (progress updates).
 */
export function showToast(content: string, icon?: number | { uri: string }, key?: string) {
    try {
        key ??= `distra-toast-${uuid4()}`;
        // Discord 354: open(key, { text, icon: Component }). Before: open({ key, content, source, icon }).
        if (usesKeyArgument()) toasts.open(key, toastOptions(content, icon));
        else toasts.open({ key, content, source: icon, icon });
    } catch (e) {
        console.warn("[Distra] toast failed:", content, e);
    }
}

/**
 * Discord's toast actions for plugins, which call `open({ key, content, source, icon })` (the API
 * before Discord 354). On 354 those calls are converted, so they don't crash the app.
 */
export const legacyToasts = {
    open(first: any, second?: any) {
        if (!usesKeyArgument() || typeof first === "string" || second !== undefined) return toasts.open(first, second);
        const { key, content, text, source, icon } = first ?? {};
        const asset = typeof icon === "number" ? icon : typeof source === "number" ? source : (icon ?? source);
        return toasts.open(key ?? `distra-toast-${uuid4()}`, toastOptions(String(content ?? text ?? ""), asset));
    },
    close: (...args: any[]) => toasts.close(...args),
};
