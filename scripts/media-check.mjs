// End-to-end check of the media path: `npm run media-check`.
//
// Starts a throwaway MediaMTX, mixer and server (temporary database, free ports), publishes
// a test Source and Translator voices with ffmpeg, and checks what comes out: the Preview,
// the Programme's picture and sound, ducking, Handover, a Destination, and recovery after
// the Source drops. A running development stack is not touched.
//
// Needs what `npm run dev-install` sets up, including ffmpeg. The Source is a 400 Hz tone
// and the voice a 1000 Hz tone, so each one's level in the Programme can be measured.
// Translators publish over RTSP here: the browser's WebRTC path is not covered.
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort, freeUdpPort, start, stop, stopAll } from './procs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'konryu-media-check';
const MEDIA_PASS = 'media-check';
const MIXER_TOKEN = 'media-check-mixer';
const SOURCE_HZ = 400;
const VOICE_HZ = 1000;
const run = promisify(execFile);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'konryu-media-'));
const logs = new Map(); // process name → output
const services = new Map(); // process name → child that must stay up
let base, cookie, mixerUrl, rtsp;

function launch(name, command, argv, options = {}) {
    const child = start(command, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    logs.set(name, logs.get(name) ?? '');
    for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (d) => logs.set(name, (logs.get(name) + d).slice(-20_000)));
    }
    child.once('error', (e) => logs.set(name, `${logs.get(name)}${e.message}\n`));
    return child;
}

// Waits until `probe` returns something truthy and returns it.
async function eventually(what, probe, ms = 30_000) {
    const until = Date.now() + ms;
    let last;
    for (;;) {
        for (const [name, child] of services) {
            if (child.exitCode !== null) throw new Error(`${name} exited with code ${child.exitCode}`);
        }
        try {
            const result = await probe((seen) => (last = JSON.stringify(seen)));
            if (result) return result;
        } catch (e) {
            last = e.message;
        }
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}; last seen: ${last}`);
        await sleep(250);
    }
}

const ok = (text) => console.log(`  ok  ${text}`);

// ---- the stack ----

async function startStack() {
    const [port, api, rtspPort, rtmp, webrtc, hls, mixer] = await Promise.all(Array.from({ length: 7 }, freePort));
    const [srt, ice] = await Promise.all([freeUdpPort(), freeUdpPort()]);
    base = `http://127.0.0.1:${port}`;
    mixerUrl = `http://127.0.0.1:${mixer}`;
    rtsp = `rtsp://konryu:${MEDIA_PASS}@127.0.0.1:${rtspPort}`;
    const local = (p) => `127.0.0.1:${p}`;

    const bin = process.env.MEDIAMTX ?? path.join(ROOT, '.dev/bin/mediamtx');
    if (!fs.existsSync(bin)) throw new Error('MediaMTX not found; run npm run dev-install');
    for (const tool of ['ffmpeg', 'ffprobe']) {
        if (spawnSync(tool, ['-version']).status !== 0) throw new Error(`${tool} not found; run npm run dev-install`);
    }
    services.set('mediamtx', launch('mediamtx', bin, [path.join(ROOT, 'docker/mediamtx.yml')], {
        cwd: tmp,
        env: {
            ...process.env,
            MTX_AUTHHTTPADDRESS: `${base}/internal/mediamtx-auth`,
            MTX_APIADDRESS: local(api), MTX_RTSPADDRESS: local(rtspPort), MTX_RTMPADDRESS: local(rtmp),
            MTX_SRTADDRESS: local(srt), MTX_HLSADDRESS: local(hls), MTX_WEBRTCADDRESS: local(webrtc),
            MTX_WEBRTCLOCALUDPADDRESS: local(ice), MTX_WEBRTCLOCALTCPADDRESS: local(ice),
        },
    }));
    services.set('mixer', launch('mixer', '/usr/bin/python3', ['-m', 'konryu_mixer'], {
        cwd: path.join(ROOT, 'mixer'),
        env: {
            ...process.env,
            GST_PLUGIN_PATH: [path.join(ROOT, '.dev/gstreamer'), process.env.GST_PLUGIN_PATH].filter(Boolean).join(':'),
            PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1',
            MEDIAMTX_HOST: '127.0.0.1', MEDIAMTX_SRT_PORT: String(srt), MEDIAMTX_RTSP_PORT: String(rtspPort),
            MEDIAMTX_USER: 'konryu', MEDIAMTX_PASS: MEDIA_PASS,
            MIXER_BIND: '127.0.0.1', MIXER_PORT: String(mixer), MIXER_TOKEN,
        },
    }));
    services.set('server', launch('server', process.execPath, ['src/index.ts'], {
        cwd: path.join(ROOT, 'server'),
        env: {
            ...process.env,
            PORT: String(port), BIND: '127.0.0.1', PUBLIC_HOST: 'localhost', TRUST_PROXY: '0',
            DB_PATH: path.join(tmp, 'media-check.sqlite'), KONRYU_PASSWORD: PASSWORD,
            MEDIAMTX_USER: 'konryu', MEDIAMTX_PASS: MEDIA_PASS,
            MEDIAMTX_API: `http://${local(api)}`, MEDIAMTX_WEBRTC: `http://${local(webrtc)}`, MEDIAMTX_HLS: `http://${local(hls)}`,
            MIXER_URL: mixerUrl, MIXER_TOKEN,
        },
    }));

    await eventually('the server', async () => (await fetch(`${base}/api/session`)).ok);
    await eventually('the mixer', async () => (await fetch(`${mixerUrl}/health`)).ok);
    await eventually('MediaMTX', async () => (await fetch(`http://${local(api)}/v3/paths/list`)).ok);
    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = login.headers.get('set-cookie').split(';')[0];
    return { srt, rtmp };
}

async function api(method, route, body) {
    const res = await fetch(`${base}${route}`, {
        method,
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${route}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
}

// Opens a WebSocket and resolves with it and the first message of the given type.
function open(url, type, hello, headers) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers });
        const timer = setTimeout(() => reject(new Error(`no ${type} from ${url}`)), 10_000);
        ws.onopen = () => hello && ws.send(JSON.stringify(hello));
        ws.onerror = () => reject(new Error(`cannot open ${url}`));
        ws.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            if (message.t !== type) return;
            clearTimeout(timer);
            resolve({ ws, message });
        };
    });
}

// What the Producer dashboard is sent.
async function dashboard() {
    const { ws, message } = await open(`${base.replace('http', 'ws')}/ws/producer`, 'state', null, { Cookie: cookie });
    ws.close();
    return message;
}

async function mixerRooms() {
    const res = await fetch(`${mixerUrl}/status`, { headers: { Authorization: `Bearer ${MIXER_TOKEN}` } });
    return (await res.json()).rooms;
}

// ---- media in ----

const tone = (hz) => ['-re', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000`];

function publishSource(port, sourceKey) {
    return launch('source', 'ffmpeg', [
        '-hide_banner', '-loglevel', 'warning',
        '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', ...tone(SOURCE_HZ),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-f', 'mpegts', `srt://127.0.0.1:${port}?streamid=publish:src/${sourceKey}&pkt_size=1316`,
    ]);
}

// A Translator: a session in the Room, as the Translator page opens one, plus their voice.
async function translator(name, room) {
    const url = `${base.replace('http', 'ws')}/ws/translator?room=${room.token}`;
    const { ws, message } = await open(url, 'welcome', { t: 'hello', name });
    const voice = launch(name, 'ffmpeg', [
        '-hide_banner', '-loglevel', 'warning', ...tone(VOICE_HZ),
        // ffmpeg's sine peaks at -18 dBFS; four times that is comfortably above the voice threshold.
        '-af', 'volume=4', '-ac', '2', '-c:a', 'libopus', '-b:a', '64k',
        '-f', 'rtsp', '-rtsp_transport', 'tcp', `${rtsp}/tr/${room.id}/${message.sessionId}`,
    ]);
    return { id: message.sessionId, leave: () => (stop(voice), ws.close()) };
}

// ---- media out ----

async function streams(mediaPath) {
    const { stdout } = await run('ffprobe', [
        '-v', 'error', '-rtsp_transport', 'tcp', '-of', 'json',
        '-show_entries', 'stream=codec_type,codec_name,width,height,sample_rate,channels,has_b_frames',
        `${rtsp}/${mediaPath}`,
    ], { timeout: 15_000 });
    const found = JSON.parse(stdout).streams;
    return { video: found.find((s) => s.codec_type === 'video'), audio: found.find((s) => s.codec_type === 'audio') };
}

// Peak amplitude of one frequency in mono samples.
function amplitude(samples, hz) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < samples.length; i++) {
        const angle = (2 * Math.PI * hz * i) / 48000;
        re += samples[i] * Math.cos(angle);
        im += samples[i] * Math.sin(angle);
    }
    return (2 * Math.hypot(re, im)) / samples.length;
}

// Listens to a Programme for two seconds.
async function listenTo(mediaPath) {
    const { stdout } = await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', `${rtsp}/${mediaPath}`,
        '-vn', '-t', '2', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1',
    ], { encoding: 'buffer', timeout: 20_000, maxBuffer: 4 << 20 });
    const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 4));
    if (samples.length < 48000) throw new Error(`only ${samples.length} audio samples from ${mediaPath}`);
    const round = (v) => Number(v.toFixed(3));
    return { source: round(amplitude(samples, SOURCE_HZ)), voice: round(amplitude(samples, VOICE_HZ)) };
}

const hear = (what, mediaPath, wanted) =>
    eventually(what, async (saw) => {
        const heard = await listenTo(mediaPath);
        saw(heard);
        return wanted(heard) && heard;
    });

// ---- the check ----

async function check() {
    const { srt, rtmp } = await startStack();

    const { id: eventId } = await api('POST', '/api/events', { name: 'Media check', autoStart: true });
    const { id: roomId } = await api('POST', `/api/events/${eventId}/rooms`, { language: 'Test' });
    // RNNoise treats a steady tone as noise, so the measured Translator joins without it.
    await api('PATCH', `/api/rooms/${roomId}/settings`, { noise_suppression: false });
    const event = async () => (await dashboard()).events.find((e) => e.id === eventId);
    const { sourceKey, rooms: [room] } = await event();
    const programme = `pg/${roomId}`;
    const settled = (r) => r?.state === 'running' && r.restarts === 0;

    let source = publishSource(srt, sourceKey);
    await eventually('the Source to arrive', async () => (await event()).sourceMode === 'srt');
    ok('Source arrives over SRT');

    const preview = await eventually('the Preview', () => streams(`pv/${eventId}`));
    if (preview.video?.codec_name !== 'h264' || preview.video.width !== 640 || preview.video.height !== 360
        || preview.video.has_b_frames !== 0 || preview.audio?.codec_name !== 'opus') {
        throw new Error(`wrong Preview: ${JSON.stringify(preview)}`);
    }
    ok('Preview is 640x360 H.264 without B-frames, with Opus audio');

    const out = await eventually('the Programme with picture and sound', async () => {
        const s = await streams(programme);
        return s.video && s.audio && s;
    });
    if (out.video.codec_name !== 'h264' || out.video.width !== 1280 || out.video.height !== 720
        || out.audio.codec_name !== 'aac' || out.audio.channels !== 2 || out.audio.sample_rate !== '48000') {
        throw new Error(`wrong Programme: ${JSON.stringify(out)}`);
    }
    ok('Programme has the Source picture (1280x720 H.264) and stereo AAC at 48 kHz');

    const alone = await hear('the Source in the Programme', programme, (t) => t.source > 0.05 && t.voice < 0.01);
    ok(`with no Translator the Source plays at full level (${alone.source})`);

    const hls = await eventually('the HLS playlist', async () => {
        const res = await fetch(`${base}/media/producer/hls/${roomId}/index.m3u8`, { headers: { Cookie: cookie } });
        return res.ok && res.text();
    });
    if (!hls.startsWith('#EXTM3U')) throw new Error(`not an HLS playlist: ${hls.slice(0, 200)}`);
    ok('the Producer can listen to the Programme over HLS');

    const first = await translator('first', room);
    await eventually('the Source to be ducked', async (saw) => {
        const r = (await mixerRooms())[roomId];
        saw(r);
        return r?.on_air === first.id && r.duck_state === 'ducked' && r.source_gain_db < -20;
    });
    const ducked = await hear('the voice over the ducked Source', programme,
        (t) => t.voice > 0.1 && t.source < alone.source * 0.2);
    ok(`a Translator goes on-air and ducks the Source (voice ${ducked.voice}, Source ${ducked.source})`);

    first.leave();
    await eventually('the voice to leave the mix', async (saw) => {
        const r = (await mixerRooms())[roomId];
        saw(r);
        return r && !(first.id in r.translators) && r.duck_state === 'no_translator' && r.source_gain_db === 0;
    });
    await hear('the Source to return to full level', programme,
        (t) => t.voice < 0.01 && t.source > alone.source * 0.8);
    ok('the Translator leaves and the Source returns to full level');

    await api('PATCH', `/api/rooms/${roomId}/settings`, { noise_suppression: true });
    const second = await translator('second', room);
    await eventually('the second Translator to join with noise suppression', async (saw) => {
        const r = (await mixerRooms())[roomId];
        saw(r);
        return settled(r) && second.id in r.translators;
    });
    await eventually('the Handover', async (saw) => {
        await api('POST', `/api/rooms/${roomId}/take`, { sessionId: second.id });
        const r = (await mixerRooms())[roomId];
        saw(r);
        return r?.on_air === second.id;
    });
    second.leave();
    ok('a second Translator joins with noise suppression and takes over');

    const { id: relayId } = await api('POST', '/api/events', { name: 'Relay' });
    const relayKey = (await dashboard()).events.find((e) => e.id === relayId).sourceKey;
    const { id: destinationId } = await api('POST', `/api/rooms/${roomId}/destinations`,
        { name: 'Relay', kind: 'rtmp', url: `rtmp://127.0.0.1:${rtmp}/src`, streamKey: relayKey });
    await eventually('the Programme to reach the Destination', async (saw) => {
        const events = (await dashboard()).events;
        const destination = events.find((e) => e.id === eventId).rooms[0].destinations[0];
        saw(destination);
        return destination.status?.state === 'forwarding' && events.find((e) => e.id === relayId).sourceReady;
    });
    await api('DELETE', `/api/destinations/${destinationId}`);
    ok('an RTMP Destination receives the Programme');

    const r = (await mixerRooms())[roomId];
    if (!settled(r)) throw new Error(`the Room pipeline restarted: ${JSON.stringify(r)}`);
    ok('the Programme ran throughout without a restart');

    stop(source);
    // Only recovery is checked: what the Programme does meanwhile is not asserted here.
    await eventually('the server to see the Source gone', async () => !(await event()).sourceReady);
    source = publishSource(srt, sourceKey);
    await eventually('the Programme picture to come back', async () => {
        const s = await streams(programme);
        return s.video && s.audio;
    });
    await hear('the Source to be heard again', programme, (t) => t.source > alone.source * 0.8);
    ok('after the Source drops and returns, the Programme has it again');

    if (logs.get('mixer').includes('Traceback')) throw new Error('the mixer logged a Python traceback');
}

let failed = false;
try {
    await check();
    console.log('media-check passed');
} catch (e) {
    failed = true;
    console.error(`\nmedia-check failed: ${e.message}`);
    for (const [name, output] of logs) {
        console.error(`\n---- ${name} ----\n${output.split('\n').slice(-40).join('\n')}`);
    }
} finally {
    services.clear();
    await stopAll();
    fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
