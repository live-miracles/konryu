// Browser check of the dashboard and the Translator page: `npm run ui-check`.
//
// Starts a throwaway server (temporary database, free ports) with a stand-in for MediaMTX
// and the mixer, drives headless Chrome through the screens at several widths, and fails on
// a page error, a native browser dialog or content that sticks out sideways. A running
// development stack is not touched. Needs Chrome or Chromium (or set CHROME to one).
//
// To run a flow of your own instead of the tour: npm run ui-check -- --flow my-flow.mjs
// The module's default export gets the logged-in dashboard with one Event and two Rooms:
//
//     export default async function ({ page, api, media, event }) {
//         await page.click('[aria-label="Edit Event"]');
//         await page.check('edit-event'); // overflow check and screenshots at every width
//     }
//
// page: goto(path), click(selector), fill(selector, value), js(expression), until(expression),
// waitFor(selector), state() (what the dashboard is sent), check(name). `media` is what the
// stand-in reports: set `down`, `paths`, `rooms` or `previews`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIDTHS = [1440, 900, 390];
const PASSWORD = 'konryu-ui-check';

const { values: args } = parseArgs({ options: { flow: { type: 'string' }, out: { type: 'string' } } });
const out = path.resolve(args.out ?? path.join(ROOT, '.dev/ui-check'));
const flow = args.flow && path.resolve(process.env.INIT_CWD ?? process.cwd(), args.flow);

const problems = [];
let screen = 'start';
let screens = 0;
const problem = (text) => {
    const line = `${screen}: ${text}`;
    if (!problems.includes(line)) problems.push(line);
};

// ---- MediaMTX and mixer stand-in ----

const media = { down: false, paths: [], rooms: {}, previews: {} };

const stub = http.createServer((req, res) => {
    req.resume();
    const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    const { pathname } = new URL(req.url, 'http://x');
    if (media.down) return send(503, { error: 'stand-in is down' });
    if (pathname === '/v3/paths/list') return send(200, { pageCount: 1, items: media.paths.map((p) => ({ ready: true, source: null, tracks: [], ...p })) });
    if (pathname === '/status') return send(200, { rooms: media.rooms, previews: media.previews });
    if (pathname === '/state' || pathname.startsWith('/v3/config/paths/') || pathname.startsWith('/v3/paths/forward-dests/')) return send(200, { items: [] });
    send(404, { error: 'not in the stand-in' });
});

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function freePort() {
    const s = net.createServer();
    const port = await listen(s);
    await new Promise((resolve) => s.close(resolve));
    return port;
}

// ---- processes ----

// Each child leads its own process group, so stopping it takes Chrome's helpers too.
const children = [];
function stopChildren() {
    for (const child of children) {
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {
            // already gone
        }
    }
}
process.on('exit', stopChildren);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

function start(command, argv, options) {
    const child = spawn(command, argv, { ...options, detached: true });
    child.done = new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
    children.push(child);
    return child;
}

async function startServer(tmp, stubPort) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const media = `http://127.0.0.1:${stubPort}`;
    let log = '';
    const server = start(process.execPath, ['src/index.ts'], {
        cwd: path.join(ROOT, 'server'),
        env: {
            ...process.env,
            PORT: String(port), BIND: '127.0.0.1', PUBLIC_HOST: 'localhost', TRUST_PROXY: '0',
            DB_PATH: path.join(tmp, 'ui-check.sqlite'), KONRYU_PASSWORD: PASSWORD,
            MEDIAMTX_PASS: 'ui-check', MEDIAMTX_API: media, MEDIAMTX_WEBRTC: media, MEDIAMTX_HLS: media,
            MIXER_URL: media, MIXER_TOKEN: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => (log += d));
    server.stderr.on('data', (d) => (log += d));
    for (let i = 0; i < 100 && server.exitCode === null; i++) {
        if (await fetch(`${base}/api/session`).catch(() => null)) return base;
        await sleep(100);
    }
    throw new Error(`the server did not start:\n${log}`);
}

// Starts headless Chrome and returns the DevTools socket address of its tab.
async function startChrome(tmp) {
    const bin = [process.env.CHROME, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
        .find((c) => c && spawnSync(c, ['--version']).status === 0);
    if (!bin) throw new Error('Chrome or Chromium not found; set CHROME to its path');
    const chrome = start(bin, [
        '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'chrome')}`,
        '--no-first-run', '--no-default-browser-check',
        // A fake microphone, so the Translator page can join.
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        ...(process.env.CI ? ['--no-sandbox'] : []),
        'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    const port = await new Promise((resolve, reject) => {
        chrome.stderr.on('data', (d) => {
            log += d;
            const m = log.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
            if (m) resolve(m[1]);
        });
        chrome.done.then(() => reject(new Error(`Chrome did not start:\n${log}`)));
    });
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return tabs.find((t) => t.type === 'page').webSocketDebuggerUrl;
}

// ---- the page ----

async function openPage(socketUrl, base) {
    const ws = new WebSocket(socketUrl);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('cannot reach Chrome'));
    });
    let seq = 0;
    const waiting = new Map();
    const send = (method, params = {}) => new Promise((resolve, reject) => {
        waiting.set(++seq, { resolve, reject });
        ws.send(JSON.stringify({ id: seq, method, params }));
    });
    ws.onmessage = ({ data }) => {
        const { id, result, error, method, params } = JSON.parse(data);
        if (id) {
            const w = waiting.get(id);
            waiting.delete(id);
            return error ? w.reject(new Error(error.message)) : w.resolve(result);
        }
        if (method === 'Runtime.exceptionThrown') {
            const d = params.exceptionDetails;
            problem(d.exception?.description?.split('\n').slice(0, 3).join(' ') ?? d.text);
        } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
            problem(params.args.map((a) => a.value ?? a.description).join(' '));
        } else if (method === 'Log.entryAdded' && params.entry.level === 'error' && params.entry.source !== 'network') {
            problem(params.entry.text); // Content-Security-Policy violations arrive here
        } else if (method === 'Page.javascriptDialogOpening') {
            problem(`native ${params.type} dialog "${params.message}" (use confirmDialog or toast)`);
            void send('Page.handleJavaScriptDialog', { accept: false });
        }
    };
    for (const domain of ['Runtime', 'Log', 'Page']) await send(`${domain}.enable`);

    const viewport = (width) => send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await viewport(WIDTHS[0]);

    const js = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
    };
    const until = async (expression, what = expression) => {
        for (let i = 0; i < 100; i++) {
            if (await js(expression).catch(() => false)) return;
            await sleep(50);
        }
        throw new Error(`timed out waiting for ${what}`);
    };
    const waitFor = (selector) => until(`!!document.querySelector(${JSON.stringify(selector)})`, selector);
    const element = (selector) => `(document.querySelector(${JSON.stringify(selector)}) ?? (() => { throw new Error('no element ' + ${JSON.stringify(selector)}) })())`;

    return {
        js,
        until,
        waitFor,
        // Names the screen that a problem found from here on is reported under.
        on: (name) => (screen = name),
        async goto(route) {
            screen = route;
            await js('window.leaving = true');
            await send('Page.navigate', { url: base + route });
            await until(`!window.leaving && !!document.querySelector('#app > :not(p.muted)')`, `${route} to render`);
        },
        click: (selector) => js(`${element(selector)}.click()`),
        fill: (selector, value) => js(`{ const el = ${element(selector)}; el.value = ${JSON.stringify(value)};
            for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true })); }`),
        state: () => js(`new Promise((resolve) => {
            const ws = new WebSocket('ws://' + location.host + '/ws/producer');
            ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'state') { ws.close(); resolve(m); } };
        })`),
        // Checks the screen as it is now at every width, and takes a screenshot of each.
        async check(name) {
            screen = name;
            screens++;
            for (const width of WIDTHS) {
                await viewport(width);
                await sleep(150);
                for (const found of await js(`(${overflows})()`)) problem(`at ${width}px, ${found}`);
                // The whole page, or only the window when a popup covers it.
                const height = await js(`document.querySelector('dialog[open]') ? innerHeight : Math.max(document.documentElement.scrollHeight, innerHeight)`);
                const shot = await send('Page.captureScreenshot', { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
                fs.writeFileSync(path.join(out, `${name}-${width}.png`), Buffer.from(shot.data, 'base64'));
            }
            await viewport(WIDTHS[0]);
        },
    };
}

// Runs in the page. Lists what sticks out sideways of the window, the top bar, a card or a
// popup. Content inside something that scrolls or clips it is meant to be wider.
function overflows() {
    const found = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) found.push(`the page scrolls sideways by ${root.scrollWidth - root.clientWidth}px`);
    const name = (el) => [el.tagName.toLowerCase(), ...el.classList].join('.');
    for (const box of document.querySelectorAll('header.topbar, .card, dialog[open]')) {
        const b = box.getBoundingClientRect();
        for (const el of box.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (!b.width || !r.width || (r.right <= b.right + 1 && r.left >= b.left - 1)) continue;
            let p = el.parentElement;
            while (p !== box && getComputedStyle(p).overflowX === 'visible') p = p.parentElement;
            if (p !== box) continue;
            found.push(`${name(el)} "${el.textContent.trim().slice(0, 30)}" sticks out of ${name(box)}`);
            break; // the first is enough; its children stick out too
        }
    }
    return found;
}

// ---- the tour ----

async function logIn(page) {
    await page.goto('/');
    await page.fill('input[type=password]', PASSWORD);
    await page.click('form button.primary');
    await page.until(`!document.querySelector('#logout').hidden && !!document.querySelector('#app > .card')`, 'the dashboard after login');
}

// One Event with a long name, two Rooms and a Destination of each kind.
async function seed(page, api) {
    const event = await api('POST', '/api/events', { name: 'Sunday programme with a rather long name' });
    const rooms = [];
    for (const language of ['Tamil', 'Portuguese (Brazil)']) rooms.push((await api('POST', `/api/events/${event.id}/rooms`, { language })).id);
    for (const destination of [
        { name: 'YouTube', kind: 'rtmp', url: 'rtmp://a.rtmp.youtube.com/live2', streamKey: 'abcd-efgh-ijkl-mnop' },
        { name: 'Partner relay', kind: 'srt', url: 'srt://relay.example.org:9000?streamid=publish:partner&passphrase=0123456789' },
    ]) await api('POST', `/api/rooms/${rooms[0]}/destinations`, destination);
    await page.until(`document.querySelectorAll('article.room').length === 2`, 'both Rooms');
    const state = await page.state();
    return state.events.find((e) => e.id === event.id);
}

async function tour(page, api) {
    const popup = async (opener, name) => {
        page.on(name);
        await page.click(opener);
        await page.waitFor('dialog[open]');
        await page.check(name);
        await page.click('dialog[open] button.ghost'); // Cancel
        await page.until(`!document.querySelector('dialog[open]')`, 'the popup to close');
    };

    await page.goto('/');
    await page.check('login');
    await logIn(page);
    await page.check('no-events');
    await popup('#app button.primary', 'new-event');

    const event = await seed(page, api);
    await api('POST', '/api/events', { name: 'Second Event' });
    media.paths = [{ name: `src/${event.sourceKey}`, source: { type: 'rtmpConn' }, tracks: ['H264', 'MPEG-4 Audio'] }];

    await page.goto(`/t/${event.rooms[0].token}`);
    await page.check('translator-join');
    await page.fill('form.join input[type=text]', 'Translator with a long name');
    await page.click('#phones');
    await page.click('form.join button.primary');
    await page.waitFor('#onair .banner');
    await page.check('translator-room');

    await page.goto('/');
    await page.waitFor('article.room');
    await page.js(`document.querySelectorAll('details').forEach((d) => (d.open = true))`);
    await page.until(`document.querySelector('.ev-status').textContent.includes('Source:')`, 'the Source');
    await page.check('dashboard');
    await popup('[aria-label="Edit Event"]', 'edit-event');
    await popup('[aria-label="Edit Room"]', 'edit-room');
    await popup('[aria-label="Delete Room"]', 'confirm');

    media.down = true;
    await page.until(`!!document.querySelector('#health .pill.bad')`, 'the error labels');
    await sleep(1000); // the mixer's label follows the media server's
    await page.check('servers-down');
}

// ---- run ----

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'konryu-ui-'));
if (!args.out) fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
try {
    const base = await startServer(tmp, await listen(stub));
    const page = await openPage(await startChrome(tmp), base);
    const api = (method, url, body) => page.js(`fetch(${JSON.stringify(url)}, {
        method: ${JSON.stringify(method)}, headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))},
    }).then(async (r) => { if (!r.ok) throw new Error(await r.text()); return r.json(); })`);
    if (flow) {
        const { default: run } = await import(pathToFileURL(flow).href);
        await logIn(page);
        const event = await seed(page, api);
        screen = 'flow';
        await run({ page, api, media, event });
    } else await tour(page, api);
} catch (e) {
    problem(e.message);
} finally {
    stopChildren();
    await Promise.all(children.map((c) => c.done));
    stub.close();
    stub.closeAllConnections();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}

console.log(problems.length ? `ui-check failed:\n  ${problems.join('\n  ')}` : `ui-check passed: ${screens} screens at ${WIDTHS.join(', ')} px`);
console.log(`screenshots: ${out}`);
process.exit(problems.length ? 1 : 0);
