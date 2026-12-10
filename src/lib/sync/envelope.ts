// The sync envelope shared by Distra for iOS and Distra Desktop (docs/SYNC.md). Pure: no Discord or
// Distra imports, so tests and the desktop plugin can use the same rules.

export const FORMAT = "distra-sync";
export const VERSION = 1;

export interface Section<T = unknown> {
    /** When this section last changed on the device that wrote it (ms since epoch). */
    updatedAt: number;
    /** "ios" or "desktop", for display. */
    by: string;
    data: T;
}

export interface Envelope {
    format: typeof FORMAT;
    version: number;
    sections: Record<string, Section>;
}

export const emptyEnvelope = (): Envelope => ({ format: FORMAT, version: VERSION, sections: {} });

/** Parses a stored envelope; anything that isn't one (or is from a newer, incompatible format) is rejected. */
export function parseEnvelope(value: unknown): Envelope {
    if (value == null || value === "") return emptyEnvelope();
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== "object" || (parsed as any).format !== FORMAT) throw new Error("Not a Distra sync file");
    if (typeof (parsed as any).version !== "number" || Math.floor((parsed as any).version) !== VERSION) {
        throw new Error(`Sync file version ${(parsed as any).version} isn't supported; update Distra`);
    }
    const sections: Record<string, Section> = {};
    for (const [name, section] of Object.entries((parsed as any).sections ?? {})) {
        const s = section as Section;
        if (s && typeof s === "object" && typeof s.updatedAt === "number" && "data" in s) sections[name] = { updatedAt: s.updatedAt, by: String(s.by ?? "?"), data: s.data };
    }
    return { format: FORMAT, version: VERSION, sections };
}

export interface LocalSection {
    updatedAt: number;
    data: unknown;
}

export interface MergeResult {
    /** Sections to apply locally (the remote copy is newer). */
    pull: Record<string, Section>;
    /** The envelope to store remotely, if it changed. */
    push: Envelope | null;
}

/**
 * Last writer wins, per section: whichever side changed a section most recently keeps it. Sections
 * only one side knows are kept. A section changed on both sides since the last sync keeps the newer
 * change; the older one is lost, which per-section timestamps keep rare.
 */
export function merge(remote: Envelope, local: Record<string, LocalSection>, device: string): MergeResult {
    const pull: Record<string, Section> = {};
    const next: Envelope = { ...remote, sections: { ...remote.sections } };
    let changed = false;
    for (const [name, mine] of Object.entries(local)) {
        const theirs = remote.sections[name];
        if (theirs && theirs.updatedAt > mine.updatedAt) {
            pull[name] = theirs;
        } else if (!theirs || mine.updatedAt > theirs.updatedAt) {
            next.sections[name] = { updatedAt: mine.updatedAt, by: device, data: mine.data };
            changed = true;
        }
    }
    return { pull, push: changed ? next : null };
}
