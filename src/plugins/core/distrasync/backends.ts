// Where the sync file lives. Like Remote Commands: something you own, nothing run by Distra.

import { settings } from "./settings";

export interface Backend {
    /** The stored file's text, or "" when there's none yet. */
    get(): Promise<string>;
    put(text: string): Promise<void>;
}

const FILE = "distra-sync.json";

async function check(response: Response, what: string) {
    if (response.ok) return response;
    const detail = await response.text().catch(() => "");
    throw new Error(`${what}: ${response.status} ${detail.slice(0, 120)}`);
}

function gist(): Backend {
    const headers = () => ({
        Authorization: `Bearer ${settings.gist.token.trim()}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
    });
    return {
        async get() {
            if (!settings.gist.id) return "";
            const response = await check(await fetch(`https://api.github.com/gists/${settings.gist.id}`, { headers: headers() }), "GitHub");
            const file = (await response.json())?.files?.[FILE];
            if (!file) return "";
            if (file.truncated && file.raw_url) return (await check(await fetch(file.raw_url, { headers: headers() }), "GitHub")).text();
            return file.content ?? "";
        },
        async put(text) {
            const body = JSON.stringify({ description: "Distra sync", files: { [FILE]: { content: text } }, ...(settings.gist.id ? {} : { public: false }) });
            const response = await check(await fetch(settings.gist.id ? `https://api.github.com/gists/${settings.gist.id}` : "https://api.github.com/gists", {
                method: settings.gist.id ? "PATCH" : "POST",
                headers: headers(),
                body,
            }), "GitHub");
            if (!settings.gist.id) settings.gist.id = (await response.json()).id;
        },
    };
}

function endpoint(): Backend {
    const headers = (): Record<string, string> => ({
        "Content-Type": "application/json",
        ...(settings.endpoint.token.trim() ? { Authorization: `Bearer ${settings.endpoint.token.trim()}` } : {}),
    });
    return {
        async get() {
            const response = await fetch(settings.endpoint.url.trim(), { headers: headers() });
            if (response.status === 404) return "";
            return (await check(response, "Sync server")).text();
        },
        async put(text) {
            await check(await fetch(settings.endpoint.url.trim(), { method: "PUT", headers: headers(), body: text }), "Sync server");
        },
    };
}

export function currentBackend(): Backend | null {
    if (settings.backend === "gist" && settings.gist.token.trim()) return gist();
    if (settings.backend === "endpoint" && /^https?:\/\//.test(settings.endpoint.url.trim())) return endpoint();
    return null;
}
