// SQLite storage for Events, Rooms and Destinations. Live state (Translators, on-air,
// chat) is kept in memory by live.ts, not here.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

export interface EventRow {
    id: number;
    name: string;
    source_key: string;
    auto_start: number;
    live: number;
    audio_bitrate: number;
    created_at: string;
}

export interface RoomRow {
    id: number;
    event_id: number;
    language: string;
    token: string;
    settings: string; // JSON: overrides of the default Audio settings
    position: number;
}

export interface DestinationRow {
    id: number;
    room_id: number;
    name: string;
    kind: 'rtmp' | 'srt';
    url: string;
    stream_key: string;
    enabled: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    auto_start INTEGER NOT NULL DEFAULT 0,
    live INTEGER NOT NULL DEFAULT 0,
    audio_bitrate INTEGER NOT NULL DEFAULT 256000,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    language TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    settings TEXT NOT NULL DEFAULT '{}',
    position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS destinations (
    id INTEGER PRIMARY KEY,
    room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('rtmp', 'srt')),
    url TEXT NOT NULL,
    stream_key TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS producer_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
`;

export function secret(bytes = 16): string {
    return crypto.randomBytes(bytes).toString('base64url');
}

export class Db {
    readonly sql: DatabaseSync;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
        this.sql.exec(SCHEMA);
    }

    // ---- events ----

    events(): EventRow[] {
        return this.sql.prepare('SELECT * FROM events ORDER BY id').all() as unknown as EventRow[];
    }

    event(id: number): EventRow | undefined {
        return this.sql.prepare('SELECT * FROM events WHERE id = ?').get(id) as unknown as EventRow | undefined;
    }

    eventBySourceKey(key: string): EventRow | undefined {
        return this.sql.prepare('SELECT * FROM events WHERE source_key = ?').get(key) as unknown as
            | EventRow
            | undefined;
    }

    createEvent(name: string, autoStart: boolean, audioBitrate: number): EventRow {
        const r = this.sql
            .prepare('INSERT INTO events (name, source_key, auto_start, audio_bitrate) VALUES (?, ?, ?, ?)')
            .run(name, secret(12), autoStart ? 1 : 0, audioBitrate);
        return this.event(Number(r.lastInsertRowid))!;
    }

    updateEvent(id: number, fields: Partial<Pick<EventRow, 'name' | 'auto_start' | 'live' | 'audio_bitrate'>>): void {
        const keys = Object.keys(fields) as (keyof typeof fields)[];
        if (keys.length === 0) return;
        const set = keys.map((k) => `${k} = ?`).join(', ');
        this.sql.prepare(`UPDATE events SET ${set} WHERE id = ?`).run(...keys.map((k) => fields[k]!), id);
    }

    regenerateSourceKey(id: number): void {
        this.sql.prepare('UPDATE events SET source_key = ? WHERE id = ?').run(secret(12), id);
    }

    deleteEvent(id: number): void {
        this.sql.prepare('DELETE FROM events WHERE id = ?').run(id);
    }

    // ---- rooms ----

    rooms(eventId?: number): RoomRow[] {
        const q =
            eventId === undefined
                ? this.sql.prepare('SELECT * FROM rooms ORDER BY event_id, position, id')
                : this.sql.prepare('SELECT * FROM rooms WHERE event_id = ? ORDER BY position, id');
        return (eventId === undefined ? q.all() : q.all(eventId)) as unknown as RoomRow[];
    }

    room(id: number): RoomRow | undefined {
        return this.sql.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as unknown as RoomRow | undefined;
    }

    roomByToken(token: string): RoomRow | undefined {
        return this.sql.prepare('SELECT * FROM rooms WHERE token = ?').get(token) as unknown as RoomRow | undefined;
    }

    createRoom(eventId: number, language: string): RoomRow {
        const pos = this.sql.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM rooms WHERE event_id = ?').get(eventId) as {
            p: number;
        };
        const r = this.sql
            .prepare('INSERT INTO rooms (event_id, language, token, position) VALUES (?, ?, ?, ?)')
            .run(eventId, language, secret(16), pos.p);
        return this.room(Number(r.lastInsertRowid))!;
    }

    updateRoom(id: number, fields: Partial<Pick<RoomRow, 'language' | 'settings'>>): void {
        const keys = Object.keys(fields) as (keyof typeof fields)[];
        if (keys.length === 0) return;
        const set = keys.map((k) => `${k} = ?`).join(', ');
        this.sql.prepare(`UPDATE rooms SET ${set} WHERE id = ?`).run(...keys.map((k) => fields[k]!), id);
    }

    regenerateRoomToken(id: number): void {
        this.sql.prepare('UPDATE rooms SET token = ? WHERE id = ?').run(secret(16), id);
    }

    deleteRoom(id: number): void {
        this.sql.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    }

    // ---- destinations ----

    destinations(roomId?: number): DestinationRow[] {
        const q =
            roomId === undefined
                ? this.sql.prepare('SELECT * FROM destinations ORDER BY room_id, id')
                : this.sql.prepare('SELECT * FROM destinations WHERE room_id = ? ORDER BY id');
        return (roomId === undefined ? q.all() : q.all(roomId)) as unknown as DestinationRow[];
    }

    destination(id: number): DestinationRow | undefined {
        return this.sql.prepare('SELECT * FROM destinations WHERE id = ?').get(id) as unknown as DestinationRow | undefined;
    }

    createDestination(roomId: number, d: Pick<DestinationRow, 'name' | 'kind' | 'url' | 'stream_key'>): DestinationRow {
        const r = this.sql
            .prepare('INSERT INTO destinations (room_id, name, kind, url, stream_key) VALUES (?, ?, ?, ?, ?)')
            .run(roomId, d.name, d.kind, d.url, d.stream_key);
        return this.destination(Number(r.lastInsertRowid))!;
    }

    updateDestination(
        id: number,
        fields: Partial<Pick<DestinationRow, 'name' | 'kind' | 'url' | 'stream_key' | 'enabled'>>,
    ): void {
        const keys = Object.keys(fields) as (keyof typeof fields)[];
        if (keys.length === 0) return;
        const set = keys.map((k) => `${k} = ?`).join(', ');
        this.sql.prepare(`UPDATE destinations SET ${set} WHERE id = ?`).run(...keys.map((k) => fields[k]!), id);
    }

    deleteDestination(id: number): void {
        this.sql.prepare('DELETE FROM destinations WHERE id = ?').run(id);
    }

    // ---- key/value ----

    get(key: string): string | undefined {
        const row = this.sql.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
        return row?.value;
    }

    set(key: string, value: string): void {
        this.sql.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    }
}
