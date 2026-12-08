// HTTP clients for MediaMTX's API and the mixer's API.

const TIMEOUT_MS = 3000;

async function call(url: string, init: RequestInit = {}): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

async function json<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim());
    return (await res.json()) as T;
}

export interface PathInfo {
    name: string;
    ready: boolean;
    source: { type: string; id?: string } | null;
    tracks?: string[];
}

export interface ForwardDestInfo {
    id: string;
    pos: number; // 1-based position in the path's forward list
    state: 'idle' | 'forwarding' | 'error';
    lastError?: string;
    outboundBytes?: number;
}

export class MediaMtx {
    private readonly api: string;

    constructor(api: string) {
        this.api = api;
    }

    async readyPaths(): Promise<Map<string, PathInfo>> {
        const out = new Map<string, PathInfo>();
        for (let page = 0; ; page++) {
            const body = await json<{ pageCount: number; items: PathInfo[] }>(
                await call(`${this.api}/v3/paths/list?itemsPerPage=500&page=${page}`),
                'mediamtx paths',
            );
            for (const p of body.items) if (p.ready) out.set(p.name, p);
            if (page + 1 >= body.pageCount) break;
        }
        return out;
    }

    // Sets a path's forward list. Unchanged Destinations keep running (MediaMTX diffs it).
    async setForward(path: string, dests: string[]): Promise<void> {
        const conf = { forward: dests.map((dest) => ({ dest })) };
        const replace = await call(`${this.api}/v3/config/paths/replace/${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(conf),
        });
        if (replace.status === 404) {
            const add = await call(`${this.api}/v3/config/paths/add/${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(conf),
            });
            if (!add.ok) throw new Error(`mediamtx add ${path}: HTTP ${add.status} ${await add.text()}`);
            return;
        }
        if (!replace.ok) throw new Error(`mediamtx replace ${path}: HTTP ${replace.status} ${await replace.text()}`);
    }

    async deletePathConf(path: string): Promise<void> {
        const res = await call(`${this.api}/v3/config/paths/delete/${path}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`mediamtx delete ${path}: HTTP ${res.status}`);
    }

    async configuredPaths(): Promise<string[]> {
        const body = await json<{ items: { name: string }[] }>(
            await call(`${this.api}/v3/config/paths/list?itemsPerPage=1000`),
            'mediamtx config paths',
        );
        return body.items.map((p) => p.name);
    }

    async forwardDests(path: string): Promise<ForwardDestInfo[]> {
        const res = await call(`${this.api}/v3/paths/forward-dests/list?path=${encodeURIComponent(path)}`);
        if (res.status === 404) return [];
        const body = await json<{ items: ForwardDestInfo[] }>(res, 'mediamtx forward dests');
        return body.items;
    }
}

export interface MixerRoomStatus {
    state: string;
    error: string | null;
    last_error: string | null;
    restarts: number;
    source_gain_db?: number;
    duck_state?: string;
    programme_peak_db?: number | null;
    on_air?: string | null;
    translators?: Record<string, { gain_db: number; peak_db: number | null; muted: boolean }>;
}

export interface MixerStatus {
    rooms: Record<string, MixerRoomStatus>;
    previews: Record<string, { state: string; error: string | null; last_error: string | null; restarts: number }>;
}

export class Mixer {
    private readonly url: string;
    private readonly token: string;

    constructor(url: string, token: string) {
        this.url = url;
        this.token = token;
    }

    private headers(): Record<string, string> {
        return this.token ? { Authorization: `Bearer ${this.token}` } : {};
    }

    async putState(state: unknown): Promise<void> {
        const res = await call(`${this.url}/state`, {
            method: 'PUT',
            headers: { ...this.headers(), 'Content-Type': 'application/json' },
            body: JSON.stringify(state),
        });
        if (!res.ok) throw new Error(`mixer state: HTTP ${res.status} ${await res.text()}`);
    }

    async status(): Promise<MixerStatus> {
        return json<MixerStatus>(await call(`${this.url}/status`, { headers: this.headers() }), 'mixer status');
    }
}
