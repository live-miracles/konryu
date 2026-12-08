// MediaMTX path names, Destination URLs, and Audio settings validation.
import { readFileSync } from 'node:fs';
import type { DestinationRow } from './db.ts';

// ---- MediaMTX paths ----
// src/<key>        a Source, published by the Event's encoder
// pv/<event>       the Event's Preview, published by the mixer
// tr/<room>/<id>   one Translator's voice, published over WHIP
// pg/<room>        a Room's Programme, published by the mixer, forwarded to Destinations

export const paths = {
    source: (sourceKey: string) => `src/${sourceKey}`,
    preview: (eventId: number) => `pv/${eventId}`,
    translator: (roomId: number, sessionId: string) => `tr/${roomId}/${sessionId}`,
    programme: (roomId: number) => `pg/${roomId}`,
};

// ---- Destinations ----

const ALLOWED_SCHEMES: Record<DestinationRow['kind'], string[]> = {
    rtmp: ['rtmp:', 'rtmps:'],
    srt: ['srt:'],
};

export function validateDestination(d: { kind: unknown; url: unknown; stream_key?: unknown; name?: unknown }): string | null {
    if (d.kind !== 'rtmp' && d.kind !== 'srt') return 'kind must be rtmp or srt';
    if (typeof d.url !== 'string' || d.url.length > 2000) return 'url is required';
    if (d.name !== undefined && (typeof d.name !== 'string' || d.name.trim() === '' || d.name.length > 100))
        return 'name is required';
    if (d.stream_key !== undefined && (typeof d.stream_key !== 'string' || d.stream_key.length > 500))
        return 'stream key is too long';
    let u: URL;
    try {
        u = new URL(d.url);
    } catch {
        return 'url is not a valid URL';
    }
    if (!ALLOWED_SCHEMES[d.kind].includes(u.protocol)) {
        return d.kind === 'rtmp' ? 'RTMP url must start with rtmp:// or rtmps://' : 'SRT url must start with srt://';
    }
    if (!u.hostname) return 'url has no host';
    if (d.kind === 'rtmp' && u.hash) return 'put the stream key in its own field, not after # in the url';
    return null;
}

// MediaMTX takes an RTMP stream key after '#': rtmp://host/app#key.
export function forwardUrl(d: Pick<DestinationRow, 'kind' | 'url' | 'stream_key'>): string {
    if (d.kind === 'rtmp' && d.stream_key) return `${d.url.replace(/\/+$/, '')}#${d.stream_key}`;
    return d.url;
}

// ---- Audio settings ----

export interface SettingField {
    key: string;
    label: string;
    type?: 'bool';
    unit?: string;
    min?: number;
    max?: number;
    step?: number;
    default: number | boolean;
}

export const audioSchema: { groups: { title: string; fields: SettingField[] }[] } = JSON.parse(
    readFileSync(new URL('../../shared/audio-settings.json', import.meta.url), 'utf8'),
);

const FIELDS = new Map(audioSchema.groups.flatMap((g) => g.fields).map((f) => [f.key, f]));

export function defaultAudioSettings(): Record<string, number | boolean> {
    return Object.fromEntries([...FIELDS.values()].map((f) => [f.key, f.default]));
}

// Validates a partial change; returns the error or null.
export function validateAudioChange(change: unknown): string | null {
    if (typeof change !== 'object' || change === null || Array.isArray(change)) return 'settings must be an object';
    for (const [k, v] of Object.entries(change)) {
        const f = FIELDS.get(k);
        if (!f) return `unknown setting ${k}`;
        if (f.type === 'bool') {
            if (typeof v !== 'boolean') return `${f.label} must be on or off`;
        } else if (typeof v !== 'number' || !Number.isFinite(v) || v < f.min! || v > f.max!) {
            return `${f.label} must be ${f.min}..${f.max} ${f.unit ?? ''}`.trim();
        }
    }
    return null;
}

export function mergeAudioSettings(current: Record<string, unknown>, change: Record<string, unknown>): Record<string, unknown> {
    const merged = { ...defaultAudioSettings(), ...current, ...change };
    if ((merged.peak_low_db as number) > (merged.peak_high_db as number)) throw new Error('Peak range low must not exceed high');
    if ((merged.gain_min_db as number) > (merged.gain_max_db as number)) throw new Error('Gain min must not exceed max');
    return merged;
}
