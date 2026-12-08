// Live state and the reconcile loop.
//
// The database holds what the Producer configured. This module holds what is happening:
// which Translators are connected, who is on-air, chat, and what MediaMTX and the mixer
// report. Every second it computes the desired mixer state and Destination forward lists
// from both, and pushes them. Everything it sends is idempotent, so a missed tick or a
// restarted mixer is corrected on the next one.
import { EventEmitter } from 'node:events';
import type { Db, EventRow, RoomRow } from './db.ts';
import { secret } from './db.ts';
import type { ForwardDestInfo, MediaMtx, Mixer, MixerStatus, PathInfo } from './clients.ts';
import { defaultAudioSettings, forwardUrl, paths } from './media.ts';

export const SESSION_GRACE_MS = 30_000;
const CHAT_KEEP = 100;

export interface TranslatorSession {
    id: string;
    roomId: number;
    name: string;
    sockets: number; // open WebSocket connections for this session
    lastSeenMs: number;
    publishing: boolean; // their voice path is live in MediaMTX
}

export interface ChatMessage {
    id: string;
    ts: number;
    from: string;
    role: 'translator' | 'producer';
    text: string;
}

interface RoomLive {
    onAir: string | null;
    muted: Set<string>;
    chat: ChatMessage[];
}

export interface Clock {
    now(): number;
}

export class Live extends EventEmitter {
    readonly sessions = new Map<string, TranslatorSession>();
    private readonly rooms = new Map<number, RoomLive>();
    readyPaths = new Map<string, PathInfo>();
    mediaError: string | null = null;
    mixerStatus: MixerStatus = { rooms: {}, previews: {} };
    mixerError: string | null = null;
    forwardStatus = new Map<number, ForwardDestInfo[]>(); // room id → dests
    private appliedForward = new Map<string, string>(); // path → JSON of dest list
    private timers: NodeJS.Timeout[] = [];
    private reconciling = false;

    private readonly db: Db;
    private readonly mediamtx: MediaMtx;
    private readonly mixer: Mixer;
    private readonly clock: Clock;

    constructor(db: Db, mediamtx: MediaMtx, mixer: Mixer, clock: Clock = { now: () => Date.now() }) {
        super();
        this.db = db;
        this.mediamtx = mediamtx;
        this.mixer = mixer;
        this.clock = clock;
    }

    // ---- Rooms --------------------------------------------------------------------

    private room(roomId: number): RoomLive {
        let r = this.rooms.get(roomId);
        if (!r) {
            r = { onAir: null, muted: new Set(), chat: [] };
            this.rooms.set(roomId, r);
        }
        return r;
    }

    onAir(roomId: number): string | null {
        return this.rooms.get(roomId)?.onAir ?? null;
    }

    muted(roomId: number): Set<string> {
        return this.rooms.get(roomId)?.muted ?? new Set();
    }

    chat(roomId: number): ChatMessage[] {
        return this.rooms.get(roomId)?.chat ?? [];
    }

    translatorsIn(roomId: number): TranslatorSession[] {
        return [...this.sessions.values()].filter((s) => s.roomId === roomId);
    }

    // ---- Translator sessions -------------------------------------------------------

    // A Translator connects (or reconnects with their earlier session id).
    join(roomId: number, name: string, resumeId?: string): TranslatorSession {
        const existing = resumeId ? this.sessions.get(resumeId) : undefined;
        if (existing && existing.roomId === roomId) {
            existing.sockets++;
            existing.name = name;
            existing.lastSeenMs = this.clock.now();
            this.emit('changed');
            return existing;
        }
        const s: TranslatorSession = {
            id: secret(16),
            roomId,
            name,
            sockets: 1,
            lastSeenMs: this.clock.now(),
            publishing: false,
        };
        this.sessions.set(s.id, s);
        this.emit('changed');
        return s;
    }

    disconnect(sessionId: string): void {
        const s = this.sessions.get(sessionId);
        if (!s) return;
        s.sockets = Math.max(0, s.sockets - 1);
        s.lastSeenMs = this.clock.now();
        this.emit('changed');
    }

    // Removes a Translator at once, e.g. when the Producer regenerates the Room link.
    kickRoom(roomId: number): void {
        for (const s of this.translatorsIn(roomId)) this.removeSession(s.id);
    }

    private removeSession(id: string): void {
        const s = this.sessions.get(id);
        if (!s) return;
        this.sessions.delete(id);
        const r = this.rooms.get(s.roomId);
        if (r) {
            if (r.onAir === id) r.onAir = null;
            r.muted.delete(id);
        }
        this.emit('kicked', id);
        this.emit('changed');
    }

    // ---- On-air, mute, chat ---------------------------------------------------------

    // Puts a Translator on-air (Handover), or no one when sessionId is null.
    take(roomId: number, sessionId: string | null): void {
        if (sessionId !== null) {
            const s = this.sessions.get(sessionId);
            if (!s || s.roomId !== roomId) throw new Error('that Translator is not in this Room');
        }
        this.room(roomId).onAir = sessionId;
        this.emit('changed');
        void this.pushMixer();
    }

    setMuted(sessionId: string, on: boolean): void {
        const s = this.sessions.get(sessionId);
        if (!s) return;
        const m = this.room(s.roomId).muted;
        if (on) m.add(sessionId);
        else m.delete(sessionId);
        this.emit('changed');
        void this.pushMixer();
    }

    addChat(roomId: number, from: string, role: ChatMessage['role'], text: string): ChatMessage {
        const msg: ChatMessage = { id: secret(8), ts: this.clock.now(), from, role, text };
        const chat = this.room(roomId).chat;
        chat.push(msg);
        if (chat.length > CHAT_KEEP) chat.splice(0, chat.length - CHAT_KEEP);
        this.emit('chat', roomId, msg);
        return msg;
    }

    forgetRoom(roomId: number): void {
        this.kickRoom(roomId);
        this.rooms.delete(roomId);
    }

    // ---- Derived state ------------------------------------------------------------

    sourceReady(ev: EventRow): boolean {
        return this.readyPaths.has(paths.source(ev.source_key));
    }

    // An Event sends its Programmes while its Source is present and it is live: by
    // Auto-start, or because the Producer pressed Go live.
    sending(ev: EventRow): boolean {
        return this.sourceReady(ev) && (ev.auto_start === 1 || ev.live === 1);
    }

    // Applies session rules after MediaMTX has been polled:
    // - a session's `publishing` follows its voice path;
    // - the first Translator heard in a Room with no one on-air goes on-air;
    // - a session with no socket and no voice for the grace period is removed.
    applySessionRules(): void {
        const now = this.clock.now();
        let changed = false;
        for (const s of [...this.sessions.values()]) {
            const publishing = this.readyPaths.has(paths.translator(s.roomId, s.id));
            if (publishing !== s.publishing) {
                s.publishing = publishing;
                changed = true;
            }
            if (publishing || s.sockets > 0) s.lastSeenMs = now;
            else if (now - s.lastSeenMs > SESSION_GRACE_MS) {
                this.removeSession(s.id);
                changed = true;
                continue;
            }
        }
        // With no one on-air, a Translator who is the only one heard in the Room goes
        // on-air: the first to join an empty Room, or the one left after the on-air
        // Translator's grace period ran out. With several, someone must press Take.
        for (const roomId of new Set([...this.sessions.values()].map((s) => s.roomId))) {
            const r = this.room(roomId);
            if (r.onAir !== null) continue;
            const heard = this.translatorsIn(roomId).filter((s) => s.publishing);
            if (heard.length === 1) {
                r.onAir = heard[0].id;
                changed = true;
            }
        }
        if (changed) this.emit('changed');
    }

    desiredMixerState(): unknown {
        const events = [];
        for (const ev of this.db.events()) {
            if (!this.sourceReady(ev)) continue;
            const sending = this.sending(ev);
            events.push({
                id: String(ev.id),
                source_path: paths.source(ev.source_key),
                preview_path: paths.preview(ev.id),
                audio_bitrate: ev.audio_bitrate,
                rooms: sending ? this.db.rooms(ev.id).map((room) => this.roomState(room)) : [],
            });
        }
        return { events };
    }

    private roomState(room: RoomRow) {
        const r = this.room(room.id);
        const heard = this.translatorsIn(room.id).filter((s) => s.publishing);
        return {
            id: String(room.id),
            programme_path: paths.programme(room.id),
            settings: { ...defaultAudioSettings(), ...JSON.parse(room.settings) },
            translators: heard.map((s) => ({ id: s.id, path: paths.translator(room.id, s.id) })),
            on_air: heard.some((s) => s.id === r.onAir) ? r.onAir : null,
            muted: [...r.muted],
        };
    }

    // ---- Loops --------------------------------------------------------------------

    start(): void {
        this.timers.push(setInterval(() => void this.reconcile(), 1000));
        this.timers.push(setInterval(() => void this.pollMixer(), 500));
        this.timers.push(setInterval(() => void this.pollForwards(), 2000));
        void this.reconcile();
    }

    stop(): void {
        for (const t of this.timers) clearInterval(t);
        this.timers = [];
    }

    async reconcile(): Promise<void> {
        if (this.reconciling) return;
        this.reconciling = true;
        try {
            try {
                this.readyPaths = await this.mediamtx.readyPaths();
                this.mediaError = null;
            } catch (e) {
                this.mediaError = (e as Error).message;
                return; // without MediaMTX nothing below can be decided
            }
            this.applySessionRules();
            await this.pushForwards();
            await this.pushMixer();
        } finally {
            this.reconciling = false;
            this.emit('tick');
        }
    }

    async pushMixer(): Promise<void> {
        try {
            await this.mixer.putState(this.desiredMixerState());
            this.mixerError = null;
        } catch (e) {
            this.mixerError = (e as Error).message;
        }
    }

    // Each Room's Programme path forwards to its enabled Destinations. Only changed lists
    // are sent; MediaMTX keeps unchanged Destinations running.
    async pushForwards(): Promise<void> {
        const wanted = new Map<string, string[]>();
        for (const room of this.db.rooms()) {
            const dests = this.db
                .destinations(room.id)
                .filter((d) => d.enabled === 1)
                .map(forwardUrl);
            wanted.set(paths.programme(room.id), dests);
        }
        for (const [path, dests] of wanted) {
            const key = JSON.stringify(dests);
            if (this.appliedForward.get(path) === key) continue;
            try {
                await this.mediamtx.setForward(path, dests);
                this.appliedForward.set(path, key);
            } catch (e) {
                this.mediaError = (e as Error).message;
            }
        }
        for (const path of [...this.appliedForward.keys()]) {
            if (wanted.has(path)) continue;
            try {
                await this.mediamtx.deletePathConf(path);
                this.appliedForward.delete(path);
            } catch (e) {
                this.mediaError = (e as Error).message;
            }
        }
    }

    // Forces every forward list to be re-sent, e.g. after MediaMTX restarted.
    resetForwards(): void {
        this.appliedForward.clear();
    }

    async pollMixer(): Promise<void> {
        try {
            this.mixerStatus = await this.mixer.status();
            this.mixerError = null;
        } catch (e) {
            this.mixerError = (e as Error).message;
        }
        this.emit('meters');
    }

    async pollForwards(): Promise<void> {
        for (const room of this.db.rooms()) {
            const path = paths.programme(room.id);
            if (!this.readyPaths.has(path)) {
                this.forwardStatus.delete(room.id);
                continue;
            }
            try {
                this.forwardStatus.set(room.id, await this.mediamtx.forwardDests(path));
            } catch {
                this.forwardStatus.delete(room.id);
            }
        }
    }

    // Called at start-up: MediaMTX may hold forward configs from an earlier run.
    async adoptExistingForwards(): Promise<void> {
        try {
            for (const name of await this.mediamtx.configuredPaths()) {
                if (name.startsWith('pg/')) this.appliedForward.set(name, '__unknown__');
            }
        } catch {
            /* MediaMTX not up yet; the first reconcile handles it */
        }
    }
}
