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
    return v === null || v === undefined || v <= -120 ? '–∞' : `${v.toFixed(0)} dB`;
}

// Width 0..100% for a level in dBFS, on a -60..0 scale.
export function meterPct(v) {
    if (v === null || v === undefined) return 0;
    return Math.max(0, Math.min(100, ((v + 60) / 60) * 100));
}

export function meter(v, label) {
    const bar = h('span.bar');
    bar.style.width = `${meterPct(v)}%`;
    if (v !== null && v !== undefined && v > -3) bar.classList.add('hot');
    return h('span.meter', { title: label ? `${label}: ${db(v)}` : db(v) }, bar);
}

export function copyButton(text, label = 'Copy') {
    const b = h('button.small', {
        type: 'button',
        onclick: async () => {
            await navigator.clipboard.writeText(text);
            b.textContent = 'Copied';
            setTimeout(() => (b.textContent = label), 1200);
        },
    }, label);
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
