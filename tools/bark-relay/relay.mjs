#!/usr/bin/env node
// Distra Bark relay: watches your Discord DMs and mentions and sends them to Bark
// (https://github.com/Finb/Bark), so a sideloaded or LiveContainer Discord, which gets no push
// notifications, still notifies you while it's closed. See README.md before running it.
//
//   node tools/bark-relay/relay.mjs [config.json]
//
// Needs Node 22+ (built-in WebSocket and fetch). No dependencies.

import { readFileSync } from "node:fs";

import { applyEvent, createState, shouldNotify } from "./filter.mjs";

const configPath = process.argv[2] ?? new URL("./config.json", import.meta.url).pathname;
const config = JSON.parse(readFileSync(configPath, "utf8"));
const token = (process.env.DISCORD_TOKEN ?? (config.tokenFile ? readFileSync(config.tokenFile, "utf8") : config.token ?? "")).trim();
if (!token) throw new Error("No Discord token: set DISCORD_TOKEN, or tokenFile in the config");
if (!config.bark?.deviceKey) throw new Error("No Bark device key in the config (bark.deviceKey)");

const options = { dms: true, mentions: true, roles: true, everyone: false, quietWhilePhoneOpen: true, ...config.notify };
const bark = { server: "https://api.day.app", group: "Discord", urlTemplate: "discord://-/channels/{guild}/{channel}", showContent: true, ...config.bark };
const GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";

const log = (...args) => console.log(new Date().toISOString(), ...args);
const state = createState();
const channels = new Map(); // id -> { name, guildId }
const guildNames = new Map();

function remember(data) {
    for (const guild of data.guilds ?? []) {
        guildNames.set(guild.id, guild.properties?.name ?? guild.name);
        for (const channel of guild.channels ?? []) channels.set(channel.id, { name: channel.name, guildId: guild.id });
    }
}

const displayName = user => user?.global_name ?? user?.username ?? "Someone";

function describe(message, reason) {
    const channel = channels.get(message.channel_id);
    const author = message.member?.nick ?? displayName(message.author);
    const content = message.content?.trim()
        || (message.attachments?.length ? "Sent an attachment" : message.sticker_items?.length ? "Sent a sticker" : message.embeds?.length ? "Sent an embed" : "New message");
    if (!message.guild_id) return { title: author, body: bark.showContent ? content : "New message" };
    return {
        title: `${author} (#${channel?.name ?? "channel"}, ${guildNames.get(message.guild_id) ?? "server"})`,
        body: bark.showContent ? content : reason === "dm" ? "New message" : "Mentioned you",
    };
}

async function sendToBark(message, reason) {
    const { title, body } = describe(message, reason);
    const url = bark.urlTemplate.replaceAll("{guild}", message.guild_id ?? "@me").replaceAll("{channel}", message.channel_id).replaceAll("{message}", message.id);
    const avatar = message.author?.avatar ? `https://cdn.discordapp.com/avatars/${message.author.id}/${message.author.avatar}.png?size=128` : undefined;
    const response = await fetch(`${bark.server.replace(/\/+$/, "")}/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ device_key: bark.deviceKey, title, body, url, icon: avatar, group: bark.group, level: config.bark?.level }),
    });
    if (!response.ok) throw new Error(`Bark answered ${response.status}: ${await response.text()}`);
}

// ---------------------------------------------------------------- gateway

let socket;
let heartbeat;
let sequence = null;
let sessionId = null;
let resumeUrl = null;
let acked = true;
let backoff = 1000;

function send(op, d) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d }));
}

function connect(resume = false) {
    clearInterval(heartbeat);
    socket = new WebSocket(resume && resumeUrl ? `${resumeUrl}/?v=10&encoding=json` : GATEWAY);
    socket.addEventListener("message", event => onPayload(JSON.parse(event.data), resume));
    socket.addEventListener("close", event => {
        clearInterval(heartbeat);
        // 4004 bad token, 4010-4014 invalid setup: don't hammer the gateway.
        if ([4004, 4010, 4011, 4012, 4013, 4014].includes(event.code)) {
            log(`Gateway closed with ${event.code} (${event.reason}); stopping`);
            process.exit(1);
        }
        const canResume = ![4007, 4009].includes(event.code) && sessionId;
        log(`Gateway closed (${event.code}); reconnecting in ${backoff / 1000}s${canResume ? " (resume)" : ""}`);
        setTimeout(() => connect(!!canResume), backoff);
        backoff = Math.min(backoff * 2, 60_000);
    });
    socket.addEventListener("error", () => { });
}

function onPayload(payload, resume) {
    if (payload.s != null) sequence = payload.s;
    switch (payload.op) {
        case 10: {
            const interval = payload.d.heartbeat_interval;
            acked = true;
            setTimeout(() => send(1, sequence), Math.random() * interval);
            heartbeat = setInterval(() => {
                if (!acked) return socket.close(4000, "missed heartbeat ack");
                acked = false;
                send(1, sequence);
            }, interval);
            if (resume && sessionId) send(6, { token, session_id: sessionId, seq: sequence });
            else send(2, {
                token,
                capabilities: 30717,
                properties: { os: "Linux", browser: "Chrome", device: "", system_locale: "en-US", browser_version: "131.0.0.0", os_version: "", referrer: "", referring_domain: "", release_channel: "stable" },
                presence: { status: "unknown", since: 0, activities: [], afk: false },
                compress: false,
                client_state: { guild_versions: {} },
            });
            break;
        }
        case 11:
            acked = true;
            break;
        case 1:
            send(1, sequence);
            break;
        case 7:
            socket.close(4000, "reconnect requested");
            break;
        case 9:
            if (!payload.d) sessionId = null;
            setTimeout(() => socket.close(4000, "invalid session"), 1000 + Math.random() * 4000);
            break;
        case 0:
            onDispatch(payload.t, payload.d);
            break;
    }
}

function onDispatch(type, data) {
    applyEvent(state, type, data);
    switch (type) {
        case "READY":
            sessionId = data.session_id;
            resumeUrl = data.resume_gateway_url;
            backoff = 1000;
            remember(data);
            log(`Connected as ${data.user?.username}; watching ${state.guildSettings.size} notification settings, ${data.guilds?.length ?? 0} servers`);
            break;
        case "RESUMED":
            backoff = 1000;
            log("Resumed");
            break;
        case "GUILD_CREATE":
            remember({ guilds: [data] });
            break;
        case "CHANNEL_CREATE":
        case "CHANNEL_UPDATE":
            if (data.guild_id) channels.set(data.id, { name: data.name, guildId: data.guild_id });
            break;
        case "MESSAGE_CREATE": {
            const reason = shouldNotify(state, data, options);
            if (reason) sendToBark(data, reason).then(() => log(`Sent ${reason} from ${data.author?.username}`), e => log("Bark failed:", e.message));
            break;
        }
    }
}

process.on("SIGTERM", () => process.exit(0));
connect();
