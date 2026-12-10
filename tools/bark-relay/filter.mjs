// Decides which gateway messages become notifications. Pure, so it's testable without Discord.

/** State from READY (and updates) that the decision needs. */
export function createState() {
    return {
        userId: null,
        /** guild id -> { muted, suppressEveryone, channels: Map<channel id, muted> } */
        guildSettings: new Map(),
        /** guild id -> my role ids */
        myRoles: new Map(),
        /** DM/group DM channel ids (DMs have no guild_id, but this tells group DMs too) */
        privateChannels: new Set(),
        /** Discord sessions of this account (from SESSIONS_REPLACE) */
        sessions: [],
    };
}

const settingsKey = guildId => guildId ?? "@me";

function applyGuildSettings(state, entry) {
    state.guildSettings.set(settingsKey(entry.guild_id), {
        muted: !!entry.muted && !(entry.mute_config?.end_time && Date.parse(entry.mute_config.end_time) < Date.now()),
        suppressEveryone: !!entry.suppress_everyone,
        channels: new Map((entry.channel_overrides ?? []).map(o => [o.channel_id, !!o.muted])),
    });
}

/** Applies a gateway dispatch (t, d) to the state. */
export function applyEvent(state, type, data) {
    switch (type) {
        case "READY": {
            state.userId = data.user?.id ?? null;
            const settings = data.user_guild_settings?.entries ?? data.user_guild_settings ?? [];
            for (const entry of settings) applyGuildSettings(state, entry);
            (data.guilds ?? []).forEach((guild, index) => {
                const member = data.merged_members?.[index]?.find?.(m => m.user_id === state.userId) ?? data.merged_members?.[index]?.[0];
                if (member?.roles) state.myRoles.set(guild.id, new Set(member.roles));
            });
            for (const channel of data.private_channels ?? []) state.privateChannels.add(channel.id);
            if (Array.isArray(data.sessions)) state.sessions = data.sessions;
            break;
        }
        case "USER_GUILD_SETTINGS_UPDATE":
            applyGuildSettings(state, data);
            break;
        case "CHANNEL_CREATE":
            if (!data.guild_id) state.privateChannels.add(data.id);
            break;
        case "GUILD_MEMBER_UPDATE":
            if (data.user?.id === state.userId) state.myRoles.set(data.guild_id, new Set(data.roles ?? []));
            break;
        case "SESSIONS_REPLACE":
            if (Array.isArray(data)) state.sessions = data;
            break;
    }
}

/** True while the phone app has an active (not idle) session: Discord on the phone shows it itself. */
export function phoneIsOpen(state) {
    return state.sessions.some(s => s?.client_info?.client === "mobile" && s.status !== "idle" && s.active !== false);
}

/**
 * Why a MESSAGE_CREATE should notify ("dm", "mention", "role", "everyone"); replies that ping you count as mentions, or null.
 * Options: { dms, mentions, roles, everyone, quietWhilePhoneOpen }.
 */
export function shouldNotify(state, message, options = {}) {
    const { dms = true, mentions = true, roles = true, everyone = false, quietWhilePhoneOpen = true } = options;
    if (!state.userId || !message?.author || message.author.id === state.userId) return null;
    if (quietWhilePhoneOpen && phoneIsOpen(state)) return null;

    const guildId = message.guild_id ?? null;
    const settings = state.guildSettings.get(settingsKey(guildId));
    const channelMuted = settings?.channels.get(message.channel_id) === true;

    if (!guildId) {
        if (!dms || channelMuted) return null;
        return "dm";
    }
    // Direct mentions get through a muted server (as in Discord), not a muted channel.
    if (channelMuted) return null;
    if (mentions && (message.mentions ?? []).some(user => user.id === state.userId)) return "mention";
    if (settings?.muted) return null;
    if (roles && (message.mention_roles ?? []).some(role => state.myRoles.get(guildId)?.has(role))) return "role";
    if (everyone && message.mention_everyone && !settings?.suppressEveryone) return "everyone";
    return null;
}
