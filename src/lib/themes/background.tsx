// A theme's background image behind the message list. The list's own background is made
// translucent by the theme's opacity so the image shows through.

import { cloneElement, isValidElement, type ReactNode } from "react";
import { ImageBackground, StyleSheet, type StyleProp, type ViewStyle } from "react-native";

import { logger } from "@/lib/logger";
import { corePatcher } from "@/lib/patcher";
import { findByFilePath } from "@/metro";

import { withOpacity } from "./color";
import { getAppliedTheme } from "./engine";

let patched = false;
let hidden = false;

export const setBackgroundHidden = (value: boolean) => void (hidden = value);

function activeBackground() {
    const background = getAppliedTheme()?.definition.background;
    if (hidden || !background?.url || (background.blur != null && typeof background.blur !== "number")) return null;
    return background;
}

function tintChatList(element: ReactNode, opacity: number): ReactNode {
    if (Array.isArray(element)) {
        const children = element.map(child => tintChatList(child, opacity));
        return children.some((child, index) => child !== element[index]) ? children : element;
    }
    if (!isValidElement<{ style?: StyleProp<ViewStyle>; children?: ReactNode }>(element)) return element;

    const { style, children } = element.props;
    if (style && "HACK_fixModalInteraction" in element.props) {
        const backgroundColor = StyleSheet.flatten(style)?.backgroundColor;
        const color = typeof backgroundColor === "string" ? backgroundColor : "#000000";
        return cloneElement(element, { style: [style, { backgroundColor: withOpacity(color, opacity) }] });
    }

    const tinted = tintChatList(children, opacity);
    return tinted === children ? element : cloneElement(element, { children: tinted });
}

export function patchChatBackground() {
    if (patched) return;
    const Messages = findByFilePath("modules/messages/native/Messages.tsx", true);
    const legacy = typeof Messages?.render === "function" ? Messages : Messages?.type;
    const renderer = typeof legacy?.render === "function"
        ? undefined
        : findByFilePath("modules/messages/native/MessagesRenderer.tsx", true);
    if (typeof legacy?.render !== "function" && typeof renderer?.type !== "function") {
        logger.warn("Theme backgrounds unavailable: message list component not found");
        return;
    }

    corePatcher.after(renderer ? "type" : "render", renderer ?? legacy, (_, ret) => {
        const background = activeBackground();
        if (!background && !renderer) return;

        // Keep the native list mounted when the memoized renderer's background changes.
        const chat = background ? tintChatList(ret, 1 - (background.opacity ?? 1)) : ret;

        return (
            <ImageBackground
                style={{ flex: 1, height: "100%" }}
                source={background ? { uri: background.url } : undefined}
                blurRadius={background?.blur}
            >
                {chat}
            </ImageBackground>
        );
    });
    patched = true;
}
