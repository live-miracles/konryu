import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db.ts';
import { Live, SESSION_GRACE_MS } from '../src/live.ts';
import type { MediaMtx, Mixer, PathInfo } from '../src/clients.ts';
import { forwardUrl, paths, validateAudioChange, validateDestination } from '../src/media.ts';

function setup() {
    const db = new Db(':memory:');
    const ready = new Set<string>();
    const forwards = new Map<string, string[]>();
    const mixerStates: any[] = [];
    const mediamtx = {
        readyPaths: async () => new Map([...ready].map((n) => [n, { name: n, ready: true, source: null } as PathInfo])),
        setForward: async (path: string, dests: string[]) => void forwards.set(path, dests),
        deletePathConf: async (path: string) => void forwards.delete(path),
        configuredPaths: async () => [...forwards.keys()],
        forwardDests: async () => [],
    } as unknown as MediaMtx;
    const mixer = {
        putState: async (s: unknown) => void mixerStates.push(s),
        status: async () => ({ rooms: {}, previews: {} }),
    } as unknown as Mixer;
    let now = 1_000_000;
    const live = new Live(db, mediamtx, mixer, { now: () => now });
    const ev = db.createEvent('Satsang', false, 256000);
    const room = db.createRoom(ev.id, 'Hindi');
    return {
        db, live, ev, room, ready, forwards, mixerStates,
        advance: (ms: number) => (now += ms),
        lastState: () => mixerStates.at(-1) as any,
    };
}

test('first Translator heard in an empty Room goes on-air; the next waits on standby', async () => {
    const t = setup();
    const a = t.live.join(t.room.id, 'Asha');
    const b = t.live.join(t.room.id, 'Bala');
    t.ready.add(paths.translator(t.room.id, a.id));
    await t.live.reconcile();
    assert.equal(t.live.onAir(t.room.id), a.id);
    t.ready.add(paths.translator(t.room.id, b.id));
    await t.live.reconcile();
    assert.equal(t.live.onAir(t.room.id), a.id);
});

test('a dropped on-air Translator keeps on-air through the grace period, then the sole one left takes over', async () => {
    const t = setup();
    const a = t.live.join(t.room.id, 'Asha');
    t.ready.add(paths.translator(t.room.id, a.id));
    await t.live.reconcile();
    const b = t.live.join(t.room.id, 'Bala');
    t.ready.add(paths.translator(t.room.id, b.id));
    await t.live.reconcile();

    // Asha's connection drops completely.
    t.live.disconnect(a.id);
    t.ready.delete(paths.translator(t.room.id, a.id));
    t.advance(SESSION_GRACE_MS / 2);
    await t.live.reconcile();
    assert.equal(t.live.onAir(t.room.id), a.id, 'still hers during grace: she may come back');

    // She reconnects with her session: still on-air, no Take needed.
    t.live.join(t.room.id, 'Asha', a.id);
    t.ready.add(paths.translator(t.room.id, a.id));
    await t.live.reconcile();
    assert.equal(t.live.onAir(t.room.id), a.id);

    // She drops again and does not come back.
    t.live.disconnect(a.id);
    t.ready.delete(paths.translator(t.room.id, a.id));
    t.advance(SESSION_GRACE_MS + 1000);
    await t.live.reconcile();
    assert.equal(t.live.sessions.has(a.id), false);
    assert.equal(t.live.onAir(t.room.id), b.id);
});

test('Take hands over; Take of someone in another Room is refused', async () => {
    const t = setup();
    const a = t.live.join(t.room.id, 'Asha');
    const b = t.live.join(t.room.id, 'Bala');
    t.ready.add(paths.translator(t.room.id, a.id));
    t.ready.add(paths.translator(t.room.id, b.id));
    t.live.take(t.room.id, a.id);
    t.live.take(t.room.id, b.id);
    assert.equal(t.live.onAir(t.room.id), b.id);
    const other = t.db.createRoom(t.ev.id, 'Tamil');
    assert.throws(() => t.live.take(other.id, a.id));
});

test('Preview runs whenever the Source is present; Rooms only once the Event is live', async () => {
    const t = setup();
    await t.live.reconcile();
    assert.deepEqual(t.lastState().events, [], 'no Source, nothing runs');

    t.ready.add(paths.source(t.ev.source_key));
    await t.live.reconcile();
    assert.equal(t.lastState().events[0].preview_path, paths.preview(t.ev.id));
    assert.deepEqual(t.lastState().events[0].rooms, [], 'not live yet');

    t.db.updateEvent(t.ev.id, { live: 1 });
    await t.live.reconcile();
    assert.equal(t.lastState().events[0].rooms[0].programme_path, paths.programme(t.room.id));
});

test('Auto-start sends as soon as the Source arrives', async () => {
    const t = setup();
    t.db.updateEvent(t.ev.id, { auto_start: 1 });
    t.ready.add(paths.source(t.ev.source_key));
    await t.live.reconcile();
    assert.equal(t.lastState().events[0].rooms.length, 1);
});

test('the mixer only hears connected Translators, and on-air only if connected', async () => {
    const t = setup();
    t.db.updateEvent(t.ev.id, { auto_start: 1 });
    t.ready.add(paths.source(t.ev.source_key));
    const a = t.live.join(t.room.id, 'Asha');
    t.ready.add(paths.translator(t.room.id, a.id));
    await t.live.reconcile();
    assert.equal(t.lastState().events[0].rooms[0].on_air, a.id);
    t.ready.delete(paths.translator(t.room.id, a.id));
    await t.live.reconcile();
    const room = t.lastState().events[0].rooms[0];
    assert.deepEqual(room.translators, []);
    assert.equal(room.on_air, null);
});

test('Destinations become the Programme path forward list; disabled ones are left out', async () => {
    const t = setup();
    t.db.createDestination(t.room.id, { name: 'YouTube', kind: 'rtmp', url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'abcd' });
    const off = t.db.createDestination(t.room.id, { name: 'CDN', kind: 'srt', url: 'srt://cdn:9000?streamid=x', stream_key: '' });
    t.db.updateDestination(off.id, { enabled: 0 });
    await t.live.reconcile();
    assert.deepEqual(t.forwards.get(paths.programme(t.room.id)), ['rtmp://a.rtmp.youtube.com/live2#abcd']);
});

test('Destination validation', () => {
    assert.equal(validateDestination({ kind: 'rtmp', url: 'rtmp://x/live', name: 'YT' }), null);
    assert.equal(validateDestination({ kind: 'rtmp', url: 'srt://x:1', name: 'YT' }), 'RTMP url must start with rtmp:// or rtmps://');
    assert.equal(validateDestination({ kind: 'srt', url: 'srt://cdn:9000?streamid=a', name: 'CDN' }), null);
    assert.match(validateDestination({ kind: 'rtmp', url: 'rtmp://x/live#key', name: 'YT' })!, /stream key/);
    assert.equal(forwardUrl({ kind: 'rtmp', url: 'rtmp://x/live/', stream_key: 'k' }), 'rtmp://x/live#k');
});

test('Audio settings validation', () => {
    assert.equal(validateAudioChange({ duck_db: -30 }), null);
    assert.match(validateAudioChange({ duck_db: -90 })!, /Duck level/);
    assert.match(validateAudioChange({ bogus: 1 })!, /unknown/);
    assert.match(validateAudioChange({ autogain_enabled: 1 })!, /on or off/);
});
