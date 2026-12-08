// HTTP routes: Producer REST API, Translator room info, the WHIP/WHEP and HLS proxy to
// MediaMTX, and MediaMTX's auth hook.
import express, { type Express, type Request, type Response } from 'express';
import type { Auth } from './auth.ts';
import { COOKIE, parseCookies } from './auth.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import type { Live } from './live.ts';
import { audioSchema, mergeAudioSettings, paths, validateAudioChange, validateDestination } from './media.ts';
import { ingestUrls } from './views.ts';

const BITRATES = [64000, 96000, 128000, 160000, 192000, 256000, 320000];

function id(req: Request, name = 'id'): number {
    const n = Number(req.params[name]);
    return Number.isInteger(n) && n > 0 ? n : -1;
}

function bad(res: Response, message: string, status = 400): void {
    res.status(status).json({ error: message });
}

function str(v: unknown, max: number): string | null {
    return typeof v === 'string' && v.trim() !== '' && v.length <= max ? v.trim() : null;
}

export function mountRoutes(app: Express, cfg: Config, db: Db, live: Live, auth: Auth): void {
    const json = express.json({ limit: '64kb' });
    const sdp = express.text({ type: ['application/sdp', 'application/trickle-ice-sdpfrag'], limit: '100kb' });
    const mediaAuth = 'Basic ' + Buffer.from(`${cfg.mediaUser}:${cfg.mediaPass}`).toString('base64');

    // ---- login ----

    app.get('/api/session', (req, res) => {
        res.json({ loggedIn: auth.sessionFromRequest(req), hasPassword: auth.hasPassword() });
    });

    app.post('/api/login', json, async (req, res) => {
        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        const r = await auth.login(req.ip ?? req.socket.remoteAddress ?? 'unknown', password);
        if (!r.token) return bad(res, r.error!, r.status);
        res.setHeader('Set-Cookie', auth.cookie(r.token, req.secure));
        res.json({ ok: true });
    });

    app.post('/api/logout', (req, res) => {
        auth.logout(parseCookies(req.headers.cookie)[COOKIE]);
        res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
        res.json({ ok: true });
    });

    // ---- Translator room info (the link's token is the credential) ----
    // Registered before the Producer router, whose login check covers all of /api.

    app.get('/api/t/:token', (req, res) => {
        const room = db.roomByToken(req.params.token);
        if (!room) return bad(res, 'This link is not valid any more. Ask the Producer for a new one.', 404);
        const ev = db.event(room.event_id)!;
        res.json({ event: ev.name, language: room.language });
    });

    // ---- Producer API ----

    const p = express.Router();
    p.use(auth.require, json);

    p.get('/config', (_req, res) => {
        res.json({ audioSchema, bitrates: BITRATES });
    });

    p.post('/events', (req, res) => {
        const name = str(req.body?.name, 100);
        if (!name) return bad(res, 'Event name is required');
        const bitrate = req.body?.audioBitrate ?? 256000;
        if (!BITRATES.includes(bitrate)) return bad(res, 'unsupported audio bitrate');
        const ev = db.createEvent(name, req.body?.autoStart === true, bitrate);
        live.emit('changed');
        res.status(201).json({ id: ev.id, ingest: ingestUrls(cfg, ev.source_key) });
    });

    p.patch('/events/:id', (req, res) => {
        const ev = db.event(id(req));
        if (!ev) return bad(res, 'no such Event', 404);
        const f: Parameters<Db['updateEvent']>[1] = {};
        if (req.body?.name !== undefined) {
            const name = str(req.body.name, 100);
            if (!name) return bad(res, 'Event name is required');
            f.name = name;
        }
        if (req.body?.autoStart !== undefined) f.auto_start = req.body.autoStart === true ? 1 : 0;
        if (req.body?.audioBitrate !== undefined) {
            if (!BITRATES.includes(req.body.audioBitrate)) return bad(res, 'unsupported audio bitrate');
            f.audio_bitrate = req.body.audioBitrate;
        }
        db.updateEvent(ev.id, f);
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    // Go live / End (for Events without Auto-start).
    p.post('/events/:id/live', (req, res) => {
        const ev = db.event(id(req));
        if (!ev) return bad(res, 'no such Event', 404);
        db.updateEvent(ev.id, { live: req.body?.live === true ? 1 : 0 });
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.post('/events/:id/regenerate-key', (req, res) => {
        const ev = db.event(id(req));
        if (!ev) return bad(res, 'no such Event', 404);
        db.regenerateSourceKey(ev.id);
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.delete('/events/:id', (req, res) => {
        const ev = db.event(id(req));
        if (!ev) return bad(res, 'no such Event', 404);
        for (const room of db.rooms(ev.id)) live.forgetRoom(room.id);
        db.deleteEvent(ev.id);
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.post('/events/:id/rooms', (req, res) => {
        const ev = db.event(id(req));
        if (!ev) return bad(res, 'no such Event', 404);
        const language = str(req.body?.language, 60);
        if (!language) return bad(res, 'language is required');
        const room = db.createRoom(ev.id, language);
        void live.reconcile();
        live.emit('changed');
        res.status(201).json({ id: room.id });
    });

    p.patch('/rooms/:id', (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        const language = str(req.body?.language, 60);
        if (!language) return bad(res, 'language is required');
        db.updateRoom(room.id, { language });
        live.emit('changed');
        res.json({ ok: true });
    });

    // Live change of Audio settings: saved, then pushed to the mixer at once.
    p.patch('/rooms/:id/settings', async (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        const err = validateAudioChange(req.body);
        if (err) return bad(res, err);
        let merged;
        try {
            merged = mergeAudioSettings(JSON.parse(room.settings), req.body);
        } catch (e) {
            return bad(res, (e as Error).message);
        }
        db.updateRoom(room.id, { settings: JSON.stringify(merged) });
        await live.pushMixer();
        live.emit('changed');
        res.json({ ok: true, settings: merged });
    });

    p.post('/rooms/:id/settings/reset', async (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        db.updateRoom(room.id, { settings: '{}' });
        await live.pushMixer();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.post('/rooms/:id/regenerate-link', (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        db.regenerateRoomToken(room.id);
        live.kickRoom(room.id);
        void live.reconcile();
        res.json({ ok: true });
    });

    p.post('/rooms/:id/take', (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        try {
            live.take(room.id, String(req.body?.sessionId ?? ''));
        } catch (e) {
            return bad(res, (e as Error).message);
        }
        res.json({ ok: true });
    });

    p.delete('/rooms/:id', (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        live.forgetRoom(room.id);
        db.deleteRoom(room.id);
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.post('/rooms/:id/destinations', (req, res) => {
        const room = db.room(id(req));
        if (!room) return bad(res, 'no such Room', 404);
        const d = { name: req.body?.name, kind: req.body?.kind, url: req.body?.url, stream_key: req.body?.streamKey ?? '' };
        const err = validateDestination(d);
        if (err) return bad(res, err);
        const row = db.createDestination(room.id, { name: d.name.trim(), kind: d.kind, url: d.url.trim(), stream_key: d.stream_key.trim() });
        void live.reconcile();
        live.emit('changed');
        res.status(201).json({ id: row.id });
    });

    p.patch('/destinations/:id', (req, res) => {
        const cur = db.destination(id(req));
        if (!cur) return bad(res, 'no such Destination', 404);
        const next = {
            name: req.body?.name ?? cur.name,
            kind: req.body?.kind ?? cur.kind,
            url: req.body?.url ?? cur.url,
            stream_key: req.body?.streamKey ?? cur.stream_key,
        };
        const err = validateDestination(next);
        if (err) return bad(res, err);
        db.updateDestination(cur.id, {
            name: next.name.trim(),
            kind: next.kind,
            url: next.url.trim(),
            stream_key: String(next.stream_key).trim(),
            ...(req.body?.enabled !== undefined ? { enabled: req.body.enabled === true ? 1 : 0 } : {}),
        });
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    p.delete('/destinations/:id', (req, res) => {
        const cur = db.destination(id(req));
        if (!cur) return bad(res, 'no such Destination', 404);
        db.deleteDestination(cur.id);
        void live.reconcile();
        live.emit('changed');
        res.json({ ok: true });
    });

    app.use('/api', p);

    // ---- WebRTC signalling proxy to MediaMTX ----
    // The browser talks only to this server; it checks the Room link and session, then
    // relays the SDP to MediaMTX with the internal credentials. Media flows directly
    // between the browser and MediaMTX over UDP.

    async function relay(req: Request, res: Response, url: string, base: string): Promise<void> {
        try {
            const r = await fetch(url, {
                method: req.method,
                headers: {
                    Authorization: mediaAuth,
                    ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}),
                    ...(req.headers['if-match'] ? { 'If-Match': String(req.headers['if-match']) } : {}),
                },
                body: req.method === 'POST' || req.method === 'PATCH' ? (req.body as string) : undefined,
                signal: AbortSignal.timeout(10_000),
            });
            res.status(r.status);
            for (const h of ['content-type', 'etag', 'link', 'accept-patch']) {
                const v = r.headers.get(h);
                if (v) res.setHeader(h, v);
            }
            const loc = r.headers.get('location');
            if (loc) res.setHeader('Location', `${base}/${encodeURIComponent(loc.split('/').pop()!)}`);
            res.send(await r.text());
        } catch (e) {
            bad(res, `media server unavailable: ${(e as Error).message}`, 502);
        }
    }

    // Resolves a Translator's media request to its MediaMTX path, or null.
    function translatorPath(req: Request, kind: 'whip' | 'whep'): string | null {
        const room = db.roomByToken(String(req.params.token));
        const s = live.sessions.get(String(req.params.sid));
        if (!room || !s || s.roomId !== room.id) return null;
        return kind === 'whip' ? paths.translator(room.id, s.id) : paths.preview(room.event_id);
    }

    for (const kind of ['whip', 'whep'] as const) {
        const base = `/media/${kind}/:token/:sid`;
        app.post(base, sdp, (req, res) => {
            const path = translatorPath(req, kind);
            if (!path) return bad(res, 'not allowed', 403);
            void relay(req, res, `${cfg.mediamtxWebrtc}/${path}/${kind}`, `/media/${kind}/${req.params.token}/${req.params.sid}`);
        });
        app.all(`${base}/:session`, sdp, (req, res) => {
            if (req.method !== 'PATCH' && req.method !== 'DELETE') return bad(res, 'method not allowed', 405);
            const path = translatorPath(req, kind);
            if (!path) return bad(res, 'not allowed', 403);
            void relay(req, res, `${cfg.mediamtxWebrtc}/${path}/${kind}/${encodeURIComponent(String(req.params.session))}`, '');
        });
    }

    // Producer watches an Event's Preview (WHEP) and listens to a Programme (HLS).
    app.post('/media/producer/whep/:eventId', auth.require, sdp, (req, res) => {
        const ev = db.event(id(req, 'eventId'));
        if (!ev) return bad(res, 'no such Event', 404);
        void relay(req, res, `${cfg.mediamtxWebrtc}/${paths.preview(ev.id)}/whep`, `/media/producer/whep/${ev.id}`);
    });
    app.delete('/media/producer/whep/:eventId/:session', auth.require, (req, res) => {
        const ev = db.event(id(req, 'eventId'));
        if (!ev) return bad(res, 'no such Event', 404);
        void relay(req, res, `${cfg.mediamtxWebrtc}/${paths.preview(ev.id)}/whep/${encodeURIComponent(String(req.params.session))}`, '');
    });

    app.get('/media/producer/hls/:roomId/:file', auth.require, async (req, res) => {
        const room = db.room(id(req, 'roomId'));
        const file = String(req.params.file);
        if (!room || !/^[\w.-]+$/.test(file)) return bad(res, 'not found', 404);
        try {
            const qs = new URL(req.originalUrl, 'http://x').search;
            const r = await fetch(`${cfg.mediamtxHls}/${paths.programme(room.id)}/${file}${qs}`, {
                headers: { Authorization: mediaAuth },
                signal: AbortSignal.timeout(15_000),
            });
            res.status(r.status);
            const ct = r.headers.get('content-type');
            if (ct) res.setHeader('Content-Type', ct);
            res.setHeader('Cache-Control', 'no-store');
            res.send(Buffer.from(await r.arrayBuffer()));
        } catch (e) {
            bad(res, `media server unavailable: ${(e as Error).message}`, 502);
        }
    });

    // ---- MediaMTX auth hook ----
    // MediaMTX asks here for every publish/read. Allowed: the internal user (mixer and
    // this server's proxy), and an encoder publishing an Event's Source with its key.

    app.post('/internal/mediamtx-auth', json, (req, res) => {
        const peer = req.socket.remoteAddress ?? '';
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return res.status(403).end();
        const b = req.body ?? {};
        if (b.user === cfg.mediaUser && b.password === cfg.mediaPass) return res.status(200).end();
        if (b.action === 'publish' && typeof b.path === 'string' && b.path.startsWith('src/')) {
            if (db.eventBySourceKey(b.path.slice(4))) return res.status(200).end();
        }
        res.status(401).end();
    });
}
