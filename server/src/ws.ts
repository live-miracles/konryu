// WebSockets for the Producer dashboard (/ws/producer) and Translators (/ws/translator).
//
// Translator protocol:
//   → {t:'hello', name, resume?}           join the Room of the ?room=<token> link
//   ← {t:'welcome', sessionId}             then {t:'state', ...} twice a second
//   → {t:'take'} | {t:'mute', on} | {t:'chat', text}
//   ← {t:'chat', msg} | {t:'chatHistory', messages} | {t:'kicked'} | {t:'error', message}
// Producer:
//   ← {t:'state', ...} twice a second, {t:'chat', roomId, msg}, {t:'chatHistory', roomId, messages}
//   → {t:'chat', roomId, text}
import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Auth } from './auth.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import type { Live } from './live.ts';
import { producerSnapshot, translatorSnapshot } from './views.ts';

const MAX_MESSAGE = 4096;
const MAX_NAME = 60;
const MAX_CHAT = 500;

function send(ws: WebSocket, msg: unknown): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function parse(data: unknown): Record<string, unknown> | null {
    try {
        const s = String(data);
        if (s.length > MAX_MESSAGE) return null;
        const v = JSON.parse(s);
        return typeof v === 'object' && v !== null ? v : null;
    } catch {
        return null;
    }
}

function cleanText(v: unknown, max: number): string | null {
    if (typeof v !== 'string') return null;
    const t = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return t.length === 0 ? null : t.slice(0, max);
}

export function attachWebSockets(server: Server, cfg: Config, db: Db, live: Live, auth: Auth): void {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
    const producers = new Set<WebSocket>();
    const translators = new Map<WebSocket, { sessionId: string; roomId: number }>();

    server.on('upgrade', (req: IncomingMessage, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://x');
        if (url.pathname === '/ws/producer') {
            if (!auth.sessionFromRequest(req)) {
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => onProducer(ws));
        } else if (url.pathname === '/ws/translator') {
            const room = db.roomByToken(url.searchParams.get('room') ?? '');
            if (!room) {
                socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => onTranslator(ws, room.id));
        } else {
            socket.destroy();
        }
    });

    function onProducer(ws: WebSocket): void {
        producers.add(ws);
        send(ws, { t: 'state', ...producerSnapshot(cfg, db, live) });
        for (const room of db.rooms()) send(ws, { t: 'chatHistory', roomId: room.id, messages: live.chat(room.id) });
        ws.on('message', (data) => {
            const m = parse(data);
            if (m?.t !== 'chat') return;
            const roomId = Number(m.roomId);
            const text = cleanText(m.text, MAX_CHAT);
            if (!db.room(roomId) || !text) return;
            live.addChat(roomId, 'Producer', 'producer', text);
        });
        ws.on('close', () => producers.delete(ws));
    }

    function onTranslator(ws: WebSocket, roomId: number): void {
        let sessionId: string | null = null;
        ws.on('message', (data) => {
            const m = parse(data);
            if (!m) return;
            const room = db.room(roomId);
            if (!room) {
                send(ws, { t: 'kicked' });
                ws.close();
                return;
            }
            if (m.t === 'hello' && sessionId === null) {
                const name = cleanText(m.name, MAX_NAME);
                if (!name) return send(ws, { t: 'error', message: 'Please enter your name' });
                const resume = typeof m.resume === 'string' ? m.resume : undefined;
                sessionId = live.join(roomId, name, resume).id;
                translators.set(ws, { sessionId, roomId });
                send(ws, { t: 'welcome', sessionId });
                send(ws, { t: 'chatHistory', messages: live.chat(roomId) });
                send(ws, { t: 'state', ...translatorSnapshot(db, live, room, sessionId) });
                return;
            }
            if (sessionId === null) return;
            if (m.t === 'take') {
                try {
                    live.take(roomId, sessionId);
                } catch (e) {
                    send(ws, { t: 'error', message: (e as Error).message });
                }
            } else if (m.t === 'mute') {
                live.setMuted(sessionId, m.on === true);
            } else if (m.t === 'chat') {
                const text = cleanText(m.text, MAX_CHAT);
                const s = live.sessions.get(sessionId);
                if (text && s) live.addChat(roomId, s.name, 'translator', text);
            }
        });
        ws.on('close', () => {
            translators.delete(ws);
            if (sessionId) live.disconnect(sessionId);
        });
    }

    let pending = false;
    const broadcast = () => {
        if (pending) return;
        pending = true;
        setImmediate(() => {
            pending = false;
            if (producers.size > 0) {
                const snap = JSON.stringify({ t: 'state', ...producerSnapshot(cfg, db, live) });
                for (const ws of producers) if (ws.readyState === ws.OPEN) ws.send(snap);
            }
            for (const [ws, { sessionId, roomId }] of translators) {
                const room = db.room(roomId);
                if (room && live.sessions.has(sessionId)) send(ws, { t: 'state', ...translatorSnapshot(db, live, room, sessionId) });
            }
        });
    };
    live.on('meters', broadcast);
    live.on('changed', broadcast);
    live.on('chat', (roomId: number, msg: unknown) => {
        for (const ws of producers) send(ws, { t: 'chat', roomId, msg });
        for (const [ws, t] of translators) if (t.roomId === roomId) send(ws, { t: 'chat', msg });
    });
    live.on('kicked', (sessionId: string) => {
        for (const [ws, t] of translators) {
            if (t.sessionId === sessionId) {
                send(ws, { t: 'kicked' });
                ws.close();
            }
        }
    });
}
