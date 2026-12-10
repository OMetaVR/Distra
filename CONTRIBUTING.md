# Contributing to Distra

Distra is a small Objective-C tweak (`tweak/`) plus a TypeScript runtime (`src/`) that runs before
Discord's own JavaScript. Most changes only touch the TypeScript side and can be tested on a phone
in a few seconds, without rebuilding the IPA.

## Setup

```sh
pnpm bootstrap          # dependencies for Distra and the built-in plugins
pnpm build              # dist/distra.js and dist/builtins.json
pnpm test               # runs dist/distra.js in a fake Discord runtime (Node)
pnpm typecheck
```

Run `pnpm test` after every build and before loading a bundle on a phone. The tests boot the real
bundle, so they catch startup errors (for example an API Hermes doesn't have) before they reach a
device.

## Testing on a phone

1. Start the dev server on your computer: `pnpm devtools`. It serves `dist/` and a remote debugger
   on port 4041, protected by the token in `dist/.devtools-token`.
2. Make the server reachable from the phone (same network, or Tailscale `serve`).
3. In Discord, turn on Settings > Distra > Developer settings, then open the Developer page. Turn
   on **Load from custom URL** with the bundle URL `https://<your server>/distra.js`, and
   **Connect to remote debugger** with `https://<your server>/?token=<token>`.
4. From the computer:

   ```sh
   node scripts/dt.mjs status                 # is the phone connected?
   node scripts/dt.mjs reload --build         # rebuild and reload Discord (foregrounded)
   node scripts/dt.mjs 'return distra.version' # run code on the phone
   node scripts/dt.mjs logs --grep Plugins
   ```

   `dt` also has helpers for the React tree: `dt.tree({ match: "UserProfile" })`.

Each launch has to stay up for 15 seconds to count as stable. Reload faster than that a few times in
a row and the boot guard starts Distra in safe mode, as it would for a real crash loop.

Turn **Load from custom URL** off when you're done. Otherwise the phone keeps loading from your computer.

## Native changes

Native code needs Theos (`THEOS=~/theos`) and a new IPA:

```sh
pnpm build:release
make -C tweak package FINALPACKAGE=1        # rootful .deb in tweak/packages/
python3 scripts/build-ipa.py --ipa Discord-decrypted.ipa --deb tweak/packages/<deb> --output Distra.ipa --cyan <cyan>
```

On a drive that forces file modes (NTFS, exFAT), add `THEOS_STAGING_DIR=/tmp/distra-stage`. CI
builds the debs and dylib for every push to `main` and `v2`, and for tags.

## Built-in plugins

Third-party plugins that ship with Distra are vendored under `builtin-plugins/sources/` at a pinned
commit (`builtin-plugins/catalog.json`). Distra's fixes to them are kept as patches:

1. Edit files under `builtin-plugins/sources/<repo>/`.
2. Run `python3 scripts/sync-plugins.py --save-patches`. This writes
   `builtin-plugins/patches/<repo>.patch`. Revert other patch files whose only change is the date.
3. `pnpm build:plugins` (or `node scripts/dt.mjs reload --plugins --build`) and test.

`python3 scripts/sync-plugins.py owner/repo` re-vendors one repository and re-applies its patch.
`docs/PLUGIN_TESTING.md` has the state of every built-in plugin.

## Porting a plugin

First-party plugins live in `src/plugins/core/<name>/` and are listed in `src/plugins/core/index.ts`.
They use Distra's APIs directly (`@/metro`, `@/lib/patcher`, `@/ui/components`). Look at a small one
first, such as `disablecallidle` or `expandablebadges`. Stop everything you start: give each plugin
its own `createPatcher(...)` and undo it in `stop()`. Distra cleans up after third-party plugins,
but core plugins are expected to clean up after themselves.

## When Discord updates

```sh
python3 scripts/canary.py --ipa NEW.ipa --baseline OLD.ipa   # what broke, from the IPAs alone
python3 scripts/canary.py --live                            # exact check on a connected phone
```

The canary lists every module lookup, asset, colour token and native class or selector that
Distra or a built-in plugin depends on and that the new Discord no longer has. With `--baseline`,
only regressions count. `--live` also checks component shapes and refreshes
`tests/fixtures/semantic-tokens-<version>.json`.

## Pull requests

- Keep commits focused, and explain *why* in the message.
- Say how you tested: tests, the phone (which Discord build), or both.
- No generated files (`dist/`, `tweak/Sources/Generated/`), Discord binaries or IPAs.
