// tools/bark-relay/filter.mjs: which gateway messages become Bark notifications.

import assert from "node:assert/strict";
import { test } from "node:test";

import { applyEvent, createState, shouldNotify } from "../tools/bark-relay/filter.mjs";

const ME = "100";
function ready(extra = {}) {
    const state = createState();
    applyEvent(state, "READY", {
        user: { id: ME },
        guilds: [{ id: "g1" }, { id: "g2" }],
        merged_members: [[{ user_id: ME, roles: ["r1"] }], [{ user_id: ME, roles: [] }]],
        user_guild_settings: { entries: [
            { guild_id: null, channel_overrides: [{ channel_id: "mutedDm", muted: true }] },
            { guild_id: "g2", muted: true, channel_overrides: [] },
            { guild_id: "g1", muted: false, suppress_everyone: true, channel_overrides: [{ channel_id: "mutedChannel", muted: true }] },
        ] },
        private_channels: [{ id: "dm1" }],
        sessions: [],
        ...extra,
    });
    return state;
}
const msg = (fields = {}) => ({ id: "m", channel_id: "c1", author: { id: "200", username: "friend" }, mentions: [], mention_roles: [], content: "hi", ...fields });

test("DMs notify, except muted ones and your own", () => {
    const state = ready();
    assert.equal(shouldNotify(state, msg({ channel_id: "dm1" })), "dm");
    assert.equal(shouldNotify(state, msg({ channel_id: "mutedDm" })), null);
    assert.equal(shouldNotify(state, msg({ channel_id: "dm1", author: { id: ME } })), null);
});

test("server messages notify for mentions and your roles only", () => {
    const state = ready();
    assert.equal(shouldNotify(state, msg({ guild_id: "g1" })), null);
    assert.equal(shouldNotify(state, msg({ guild_id: "g1", mentions: [{ id: ME }] })), "mention");
    assert.equal(shouldNotify(state, msg({ guild_id: "g1", mention_roles: ["r1"] })), "role");
    assert.equal(shouldNotify(state, msg({ guild_id: "g1", mention_roles: ["other"] })), null);
    assert.equal(shouldNotify(state, msg({ guild_id: "g1", channel_id: "mutedChannel", mentions: [{ id: ME }] })), null);
});

test("muted servers only let direct mentions through", () => {
    const state = ready();
    assert.equal(shouldNotify(state, msg({ guild_id: "g2", mentions: [{ id: ME }] })), "mention");
    assert.equal(shouldNotify(state, msg({ guild_id: "g2", mention_everyone: true }), { everyone: true }), null);
});

test("@everyone is opt-in and respects suppression", () => {
    const state = ready();
    const everyone = msg({ guild_id: "g1", mention_everyone: true });
    assert.equal(shouldNotify(state, everyone), null);
    assert.equal(shouldNotify(state, everyone, { everyone: true }), null, "g1 suppresses @everyone");
    applyEvent(state, "USER_GUILD_SETTINGS_UPDATE", { guild_id: "g1", muted: false, suppress_everyone: false, channel_overrides: [] });
    assert.equal(shouldNotify(state, everyone, { everyone: true }), "everyone");
});

test("stays quiet while Discord is open on the phone", () => {
    const state = ready();
    applyEvent(state, "SESSIONS_REPLACE", [{ client_info: { client: "mobile", os: "ios" }, status: "online", active: true }]);
    assert.equal(shouldNotify(state, msg({ channel_id: "dm1" })), null);
    assert.equal(shouldNotify(state, msg({ channel_id: "dm1" }), { quietWhilePhoneOpen: false }), "dm");
    applyEvent(state, "SESSIONS_REPLACE", [{ client_info: { client: "mobile", os: "ios" }, status: "idle", active: false }]);
    assert.equal(shouldNotify(state, msg({ channel_id: "dm1" })), "dm");
});
