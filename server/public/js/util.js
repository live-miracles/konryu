// Small DOM and formatting helpers shared by the dashboard and the Translator page.

// h('div.card', {onclick}, child, 'text', ...) → element
export function h(tag, attrs, ...children) {
    const [name, ...classes] = tag.split('.');
    const el = document.createElement(name || 'div');
    if (classes.length) el.className = classes.join(' ');
    if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
        children.unshift(attrs);
        attrs = null;
    }
    for (const [k, v] of Object.entries(attrs ?? {})) {
        if (v === undefined || v === null || v === false) continue;
        if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k in el && typeof v !== 'string') el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
        if (c === null || c === undefined || c === false) continue;
        el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
}

export async function api(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

export function db(v) {
    return v === null || v === undefined || v <= -120 ? '–' : `${v.toFixed(0)} dB`;
}

// The meter's scale, as in bunryu and vMix: [from dB, to dB, % of the width]. The loud
// end gets more room. The zone colours in style.css break at the same points.
const METER_ZONES = [
    [-91, -90, 7],
    [-90, -36, 28],
    [-36, -18, 25],
    [-18, -6, 25],
    [-6, -1, 12],
    [-1, 0, 3],
];

// Width 0..100% for a level in dBFS.
export function meterPct(v) {
    if (v === null || v === undefined) return 0;
    let pct = 0;
    for (const [from, to, width] of METER_ZONES) {
        if (v < from) break;
        pct += ((Math.min(v, to) - from) / (to - from)) * width;
    }
    return pct;
}

export function meter(v, label) {
    const bar = h('span.bar');
    // Clipped rather than resized, so each colour stays at its place on the scale.
    bar.style.clipPath = `inset(0 ${100 - meterPct(v)}% 0 0)`;
    return h('span.meter', { title: label ? `${label}: ${db(v)}` : db(v) }, bar);
}

const EYE = '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>';
const EYE_OFF = '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/>';

function paintEye(button, shown, label) {
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = svg(shown ? EYE_OFF : EYE, 18);
}

const PENCIL = '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/>';
const TRASH = '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-1 2-1h4c1 0 2 1 2 2v1"/><path d="M10 11v6"/><path d="M14 11v6"/>';

const svg = (paths, size = 15) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

function iconButton(paths, label, onclick, cls = '') {
    const b = h(`button.small.ghost.icon${cls}`, { type: 'button', title: label, 'aria-label': label, onclick });
    b.innerHTML = svg(paths);
    return b;
}

const SPEAKER = '<path d="M11 5 6 9H2v6h4l5 4V5Z"/>';
const SOUND_ON = `${SPEAKER}<path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/>`;
const SOUND_OFF = `${SPEAKER}<path d="m22 9-6 6"/><path d="m16 9 6 6"/>`;

// A speaker button: crossed out while muted, with sound waves while playing.
export function soundButton(on, noun, onclick) {
    const b = iconButton(on ? SOUND_ON : SOUND_OFF, `${on ? 'Mute' : 'Listen to'} ${noun}`, onclick, on ? '.listen-on' : '');
    b.setAttribute('aria-pressed', String(on));
    return b;
}

export const editButton = (label, onclick) => iconButton(PENCIL, label, onclick);
export const deleteButton = (label, onclick) => iconButton(TRASH, label, onclick, '.danger');

// A styled replacement for window.confirm(). Resolves true only for the confirm button:
// Cancel, Escape and a click outside the popup resolve false.
export function confirmDialog({ title, message, confirmLabel, danger = true }) {
    return new Promise((resolve) => {
        const cancel = h('button.ghost', { type: 'submit', value: 'cancel' }, 'Cancel');
        const ok = h(danger ? 'button.destructive' : 'button.primary', { type: 'submit', value: 'confirm' }, confirmLabel);
        const dlg = h('dialog', {
            onclose: () => {
                dlg.remove();
                resolve(dlg.returnValue === 'confirm');
            },
            onclick: (e) => {
                const r = dlg.getBoundingClientRect();
                if (e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dlg.close();
            },
        }, h('form', { method: 'dialog' }, h('h2', title), h('p', message), h('div.row', cancel, ok)));
        document.body.append(dlg);
        dlg.showModal();
        // A destructive confirmation starts on Cancel, so a stray Enter is safe.
        (danger ? cancel : ok).focus();
    });
}

// A password input with an eye button inside it that shows and hides what is typed.
export function passwordField(input, noun = 'password') {
    const b = h('button.ghost', { type: 'button' });
    const paint = () => {
        const shown = input.type === 'text';
        paintEye(b, shown, `${shown ? 'Hide' : 'Show'} ${noun}`);
    };
    b.onclick = () => {
        input.type = input.type === 'password' ? 'text' : 'password';
        paint();
    };
    paint();
    return h('div.password', input, b);
}

const MASK = '••••••••';
const REVEAL_MS = 15_000;
// Values revealed with the eye button, until the time given: a re-render keeps them shown.
const revealUntil = new Map();

// `text` with each secret replaced by the mask, also where it sits URL-encoded.
export function maskSecrets(text, secrets) {
    let out = text;
    for (const secret of secrets.filter(Boolean)) {
        for (const form of [secret, encodeURIComponent(secret)]) out = out.split(form).join(MASK);
    }
    return out;
}

// Puts `value` into `el` with its secrets masked, and adds an eye button that shows them
// for 15 seconds. A value with nothing to mask is shown as it is, without the button.
export function secretValue(el, value, secrets, noun) {
    const masked = maskSecrets(value, secrets);
    el.textContent = masked;
    if (masked === value) return h('div.val', el);
    const b = h('button.small.ghost.icon', { type: 'button' });
    let timer;
    const paint = () => {
        const left = (revealUntil.get(value) ?? 0) - Date.now();
        const shown = left > 0;
        el.textContent = shown ? value : masked;
        paintEye(b, shown, shown ? `Hide ${noun}` : `Show ${noun} for ${REVEAL_MS / 1000} s`);
        clearTimeout(timer);
        if (shown) timer = setTimeout(paint, left + 50);
    };
    b.onclick = () => {
        if ((revealUntil.get(value) ?? 0) > Date.now()) revealUntil.delete(value);
        else revealUntil.set(value, Date.now() + REVEAL_MS);
        paint();
    };
    paint();
    return h('div.val', el, b);
}

const COPY = '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
const CHECK = '<path d="M20 6 9 17l-5-5"/>';

export function copyIconButton(text, noun, primary) {
    const b = h(`button.small.icon${primary ? '.soft' : '.ghost'}`, { type: 'button', title: `Copy ${noun}`, 'aria-label': `Copy ${noun}` });
    const paint = (paths) => (b.innerHTML = svg(paths));
    b.onclick = async () => {
        await navigator.clipboard.writeText(text);
        paint(CHECK);
        setTimeout(() => paint(COPY), 1200);
    };
    paint(COPY);
    return b;
}

export function toast(message, kind = 'error') {
    const t = h(`div.toast.${kind}`, message);
    document.body.append(t);
    setTimeout(() => t.remove(), 5000);
}

export function bytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function time(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// A WebSocket that reconnects with back-off.
/**
 * @param {string} path
 * @param {{ onOpen?: (ws: WebSocket) => void, onMessage: (msg: any) => void, onState?: (s: 'open' | 'closed') => void }} handlers
 */
export function socket(path, { onOpen, onMessage, onState }) {
    let ws;
    let delay = 500;
    let closed = false;
    const connect = () => {
        const proto = location.protocol === 'https:' ? 'wss' : 'ws';
        ws = new WebSocket(`${proto}://${location.host}${path}`);
        ws.onopen = () => {
            delay = 500;
            onState?.('open');
            onOpen?.(ws);
        };
        ws.onmessage = (e) => onMessage(JSON.parse(e.data));
        ws.onclose = () => {
            onState?.('closed');
            if (!closed) setTimeout(connect, (delay = Math.min(delay * 2, 8000)));
        };
    };
    connect();
    return {
        send: (msg) => ws?.readyState === 1 && ws.send(JSON.stringify(msg)),
        close: () => {
            closed = true;
            ws?.close();
        },
    };
}

// Like el.replaceChildren, but skips null/undefined/false (which replaceChildren would
// print as text).
export function fill(el, ...children) {
    el.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
}
