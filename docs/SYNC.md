# Distra Sync format

Distra for iOS (`src/lib/sync`, Settings > Distra > Sync) and Distra Desktop (built-in `DistraSync`, Settings > Cloud) share
settings through one JSON file, stored where the user chooses: a private GitHub Gist (file
`distra-sync.json`) or any HTTPS URL that answers `GET` with the file (or 404 when there's none yet)
and stores the body of a `PUT`, with an optional `Authorization: Bearer <token>`.

## Envelope (version 1)

```json
{
    "format": "distra-sync",
    "version": 1,
    "sections": {
        "pinDms": { "updatedAt": 1796914914176, "by": "ios", "data": { ... } }
    }
}
```

- `updatedAt`: when the section last changed on the device that wrote it, in milliseconds.
- `by`: `"ios"` or `"desktop"`, for display only.
- Readers ignore sections they don't know, and keep them when writing the file back.
- A change that old readers can't handle gets a new `version`. Readers refuse versions they don't
  know, and never overwrite them.

## Sections

| id | data | iOS | Desktop |
|---|---|---|---|
| `pinDms` | `{ categories: { [userId]: Category[] }, pinOrder: "recent" \| "custom", canCollapseDmSection: boolean }`, where `Category` is `{ id, name, color, channels: string[], collapsed? }` | Pin DMs settings | PinDMs `userBasedCategoryList`, `pinOrder`, `canCollapseDmSection` |
| `blockKeywords` | `{ keywords: string[], useRegex: boolean, caseSensitive: boolean }` | Block Keywords | BlockKeywords `blockedWords` (comma separated), `useRegex`, `caseSensitive` |
| `timezones` | `{ zones: { [userId]: string } }` (IANA zone names) | Timezones `zones` | Timezones DataStore `vencord-timezones` |

## Merging

Each device remembers when it last changed each section locally. To sync, it reads the file, then
for each section:

- the file's copy is newer: apply it locally, and remember its `updatedAt` as the local change time;
- the local copy is newer, or the file doesn't have the section: write the local copy into the file;
- the same: nothing to do.

It writes the file back only if a section changed. Last writer wins per section, so when two devices
change the same section before either syncs, the older change is lost. Devices sync on start, a few
seconds after a local change, and every few minutes.
