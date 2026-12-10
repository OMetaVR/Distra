# Bark relay

Sideloaded Discord (free developer certificates) and Discord in LiveContainer get no push
notifications, and iOS suspends the app shortly after it leaves the screen. Distra's Notifications
plugin covers the seconds after you leave; this relay covers the rest. It runs on a computer or
server that stays on, watches your DMs and mentions, and sends them to
[Bark](https://github.com/Finb/Bark), a free App Store app with real push notifications. Tapping a
notification opens the channel in Discord.

> **Read this first.** The relay logs in to Discord with your account token, like a second Discord
> client. It only reads: it never sends messages or changes anything. But using a user token outside
> the official apps is against Discord's Terms of Service, and Discord could act on that. Use it at
> your own risk. Your token gives full access to your account: keep the token file private
> (`chmod 600`), never put it in the repository, and run the relay only on a machine you control.

## Setup

1. Install **Bark** from the App Store, open it, and copy your device key (the part after
   `https://api.day.app/` in its example URL).
2. Put your Discord token in a file only you can read, for example `~/.config/distra/discord-token`.
3. Copy `config.example.json` to `config.json` (ignored by git) and fill in `tokenFile` and
   `bark.deviceKey`. You can also pass the token in the `DISCORD_TOKEN` environment variable.
4. Run it with Node 22 or newer: `node tools/bark-relay/relay.mjs tools/bark-relay/config.json`.

To keep it running, use a systemd user service:

```ini
# ~/.config/systemd/user/distra-bark-relay.service
[Unit]
Description=Distra Bark relay
After=network-online.target

[Service]
ExecStart=/usr/bin/node /path/to/Distra/tools/bark-relay/relay.mjs /path/to/Distra/tools/bark-relay/config.json
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

Then run `systemctl --user enable --now distra-bark-relay`. If it should run while you're logged
out, also run `loginctl enable-linger`.

## What notifies

The relay follows Discord's main rules: DMs and group DMs, direct mentions (including replies that
ping you), and role mentions. Muted DMs and channels stay quiet, and so do muted servers, except for
direct mentions. `@everyone` is off by default (`notify.everyone`). While Discord is open on your
phone, the relay stays quiet (`notify.quietWhilePhoneOpen`), because Discord shows those messages
itself.

## Tap link

`bark.urlTemplate` is opened when you tap a notification. `{guild}` (`@me` for DMs), `{channel}` and
`{message}` are filled in. The default, `discord://-/channels/{guild}/{channel}`, opens the channel
in a standalone install. In LiveContainer, use a link your LiveContainer setup opens Discord with, or
just `discord://`.
