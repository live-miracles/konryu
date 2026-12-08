// Runtime configuration, from environment variables only.

function int(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
    return n;
}

function required(name: string, fallback?: string): string {
    const v = process.env[name] ?? fallback;
    if (!v) throw new Error(`${name} must be set`);
    return v;
}

export interface Config {
    port: number;
    bind: string;
    dbPath: string;
    // Public host name or IP that encoders and Translators reach this server on.
    publicHost: string;
    publicSrtPort: number;
    publicRtmpPort: number;
    mediamtxApi: string;
    mediamtxWebrtc: string;
    mediamtxHls: string;
    mediaUser: string;
    mediaPass: string;
    mixerUrl: string;
    mixerToken: string;
    trustProxy: boolean;
}

export function loadConfig(): Config {
    return {
        port: int('PORT', 8080),
        bind: process.env.BIND ?? '0.0.0.0',
        dbPath: process.env.DB_PATH ?? 'konryu.sqlite',
        publicHost: process.env.PUBLIC_HOST ?? 'localhost',
        publicSrtPort: int('PUBLIC_SRT_PORT', 8890),
        publicRtmpPort: int('PUBLIC_RTMP_PORT', 1935),
        mediamtxApi: process.env.MEDIAMTX_API ?? 'http://127.0.0.1:9997',
        mediamtxWebrtc: process.env.MEDIAMTX_WEBRTC ?? 'http://127.0.0.1:8889',
        mediamtxHls: process.env.MEDIAMTX_HLS ?? 'http://127.0.0.1:8888',
        mediaUser: required('MEDIAMTX_USER', 'konryu'),
        mediaPass: required('MEDIAMTX_PASS'),
        mixerUrl: process.env.MIXER_URL ?? 'http://127.0.0.1:9000',
        mixerToken: process.env.MIXER_TOKEN ?? '',
        trustProxy: process.env.TRUST_PROXY === '1',
    };
}
