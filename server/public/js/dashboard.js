// Producer dashboard. The page is rebuilt only when the structure (Events, Rooms,
// Translators, Destinations) changes; meters and states are updated in place twice a
// second, so inputs and sliders keep their focus while live.
import { h, fill, api, bytes, copyButton, db, meter, socket, time, toast } from './util.js';
import { WhepPlayer } from './rtc.js';

const app = document.getElementById('app');
const tabs = document.getElementById('eventTabs');
const health = document.getElementById('health');

let config;
let snap = null;
let structureKey = '';
let selected = Number(localStorage.getItem('konryu.event')) || null;
const chats = new Map(); // room id → messages
const live = new Map(); // element key → update(snapshot) function
const openPanels = new Set(JSON.parse(localStorage.getItem('konryu.open') ?? '[]'));

// A <details> panel that stays open or closed across re-renders and reloads.
function panel(key, cls, defaultOpen, ...children) {
    const open = openPanels.has(key) || (defaultOpen && !openPanels.has(`!${key}`));
    return h(`details.${cls}`, {
        open,
        ontoggle: (e) => {
            openPanels.delete(key);
            openPanels.delete(`!${key}`);
            openPanels.add(e.target.open ? key : `!${key}`);
            localStorage.setItem('konryu.open', JSON.stringify([...openPanels]));
        },
    }, ...children);
}
let ws;
let previewPlayer = null;
let hls = null;

async function main() {
    const session = await api('GET', '/api/session');
    if (!session.loggedIn) return renderLogin(session.hasPassword);
    document.getElementById('logout').hidden = false;
    document.getElementById('logout').onclick = async () => {
        await api('POST', '/api/logout');
        location.reload();
    };
    config = await api('GET', '/api/config');
    ws = socket('/ws/producer', {
        onMessage,
        onState: (s) => s !== 'open' && (fill(health, h('span.pill.warn', 'Reconnecting…'))),
    });
}

function renderLogin(hasPassword) {
    const pw = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
    fill(app, 
        h('form.card.join', {
            onsubmit: async (e) => {
                e.preventDefault();
                try {
                    await api('POST', '/api/login', { password: pw.value });
                    location.reload();
                } catch (err) {
                    toast(err.message);
                }
            },
        },
            h('h2', 'Producer login'),
            hasPassword ? pw : h('p', 'No password is set yet. Set KONRYU_PASSWORD or run `npm run set-password` on the server.'),
            hasPassword ? h('button.primary', { type: 'submit' }, 'Log in') : null,
        ),
    );
    pw.focus();
}

function onMessage(m) {
    if (m.t === 'state') {
        snap = m;
        const key = JSON.stringify(structureOf(m));
        if (key !== structureKey) {
            structureKey = key;
            render();
        }
        updateLive();
    } else if (m.t === 'chatHistory') {
        chats.set(m.roomId, m.messages);
        renderChat(m.roomId);
    } else if (m.t === 'chat') {
        if (!chats.has(m.roomId)) chats.set(m.roomId, []);
        chats.get(m.roomId).push(m.msg);
        renderChat(m.roomId);
    }
}

// What, when changed, needs a full re-render. Live values and Audio settings are left out.
function structureOf(s) {
    return s.events.map((e) => ({
        id: e.id, name: e.name, autoStart: e.autoStart, live: e.live, bitrate: e.audioBitrate, key: e.sourceKey,
        rooms: e.rooms.map((r) => ({
            id: r.id, language: r.language, token: r.token,
            destinations: r.destinations.map((d) => [d.id, d.name, d.kind, d.url, d.streamKey, d.enabled]),
        })),
    }));
}

function currentEvent() {
    return snap.events.find((e) => e.id === selected) ?? snap.events[0] ?? null;
}

function watch(key, fn) {
    live.set(key, fn);
}

function updateLive() {
    const issues = [];
    if (snap.mediaError) issues.push(h('span.pill.bad', { title: snap.mediaError }, 'Media server error'));
    if (snap.mixerError) issues.push(h('span.pill.bad', { title: snap.mixerError }, 'Mixer unreachable'));
    fill(health, ...(issues.length ? issues : [h('span.pill.ok', 'All systems OK')]));
    for (const fn of live.values()) fn(snap);
}

// ---- render ----

function render() {
    live.clear();
    const ev = currentEvent();
    selected = ev?.id ?? null;
    fill(tabs, 
        ...snap.events.map((e) =>
            h(`button.tab${e.id === selected ? '.active' : ''}`, {
                type: 'button',
                onclick: () => {
                    selected = e.id;
                    localStorage.setItem('konryu.event', String(e.id));
                    structureKey = '';
                    onMessage({ t: 'state', ...snap });
                },
            }, e.name, h('span.dot', { dataset: { ev: e.id } }))),
        h('button.tab.add', { type: 'button', onclick: newEventForm }, '+ Event'),
    );
    watch('tabs', (s) => {
        for (const dot of tabs.querySelectorAll('.dot')) {
            const e = s.events.find((x) => String(x.id) === dot.dataset.ev);
            dot.className = `dot ${e?.sending ? 'live' : e?.sourceReady ? 'ready' : ''}`;
        }
    });
    if (!ev) {
        fill(app, h('div.card', h('h2', 'No Events yet'), h('p', 'Create an Event to get a Source address and add language Rooms.'), h('button.primary', { onclick: newEventForm }, 'New Event')));
        return;
    }
    fill(app, renderEvent(ev), h('section.rooms', ev.rooms.map((r) => renderRoom(ev, r)), renderAddRoom(ev)));
    for (const r of ev.rooms) renderChat(r.id);
}

function newEventForm() {
    const name = h('input', { type: 'text', placeholder: 'Event name', maxlength: 100, required: true });
    const auto = h('input', { type: 'checkbox' });
    const dlg = h('dialog',
        h('form', {
            method: 'dialog',
            onsubmit: async (e) => {
                e.preventDefault();
                try {
                    const r = await api('POST', '/api/events', { name: name.value, autoStart: auto.checked });
                    selected = r.id;
                    localStorage.setItem('konryu.event', String(r.id));
                    dlg.close();
                    dlg.remove();
                } catch (err) {
                    toast(err.message);
                }
            },
        },
            h('h3', 'New Event'),
            h('label', 'Name', name),
            h('label.check', auto, ' Auto-start: go live as soon as the Source arrives'),
            h('div.row', h('button.primary', { type: 'submit' }, 'Create'), h('button', { type: 'button', onclick: () => dlg.remove() }, 'Cancel')),
        ));
    document.body.append(dlg);
    dlg.showModal();
    name.focus();
}

function renderEvent(ev) {
    const status = h('div.ev-status');
    watch(`ev-${ev.id}`, (s) => {
        const e = s.events.find((x) => x.id === ev.id);
        if (!e) return;
        const pills = [
            e.sourceReady ? h('span.pill.ok', `Source: ${e.sourceTracks.join(' + ') || 'present'}`) : h('span.pill.warn', 'No Source'),
            e.sending ? h('span.pill.live', 'LIVE') : e.autoStart ? h('span.pill', 'Auto-start: waiting for Source') : e.live ? h('span.pill', 'Go live pressed: waiting for Source') : h('span.pill', 'Not live'),
            e.preview ? h(`span.pill${e.preview.state === 'running' ? '.ok' : '.warn'}`, { title: e.preview.error ?? '' }, `Preview: ${e.preview.state}`) : null,
        ];
        fill(status, ...pills);
    });

    const goLive = ev.autoStart
        ? null
        : ev.live
          ? h('button.danger', { type: 'button', onclick: () => confirm(`End "${ev.name}"? All its Programmes stop.`) && act('POST', `/api/events/${ev.id}/live`, { live: false }) }, 'End')
          : h('button.golive', { type: 'button', onclick: () => act('POST', `/api/events/${ev.id}/live`, { live: true }) }, 'Go live');

    const bitrate = h('select', { onchange: (e) => act('PATCH', `/api/events/${ev.id}`, { audioBitrate: Number(e.target.value) }) },
        config.bitrates.map((b) => h('option', { value: b, selected: b === ev.audioBitrate }, `${b / 1000} kbps`)));
    const auto = h('input', { type: 'checkbox', checked: ev.autoStart, onchange: (e) => act('PATCH', `/api/events/${ev.id}`, { autoStart: e.target.checked }) });
    const video = h('video.preview', { autoplay: true, playsInline: true, controls: true, muted: true });
    const watchBtn = h('button', {
        type: 'button',
        onclick: () => {
            if (previewPlayer) {
                previewPlayer.stop();
                previewPlayer = null;
                video.srcObject = null;
                watchBtn.textContent = 'Watch Preview';
                return;
            }
            previewPlayer = new WhepPlayer(`/media/producer/whep/${ev.id}`, video, () => {});
            previewPlayer.start();
            watchBtn.textContent = 'Stop Preview';
        },
    }, previewPlayer ? 'Stop Preview' : 'Watch Preview');

    return h('section.card.event',
        h('div.row.spread',
            h('h2', ev.name),
            h('div.row', status, goLive),
        ),
        h('div.grid2',
            h('div',
                h('h3', 'Source'),
                h('p.muted.small', 'Send the Event from your encoder to one of these. Use H.264 video with AAC audio.'),
                h('div.kv', h('span', 'SRT'), h('code', ev.ingest.srt), copyButton(ev.ingest.srt)),
                h('div.kv', h('span', 'RTMP server'), h('code', ev.ingest.rtmpServer), copyButton(ev.ingest.rtmpServer)),
                h('div.kv', h('span', 'Stream key'), h('code.secret', ev.ingest.rtmpKey), copyButton(ev.ingest.rtmpKey)),
                h('div.row',
                    h('button.small', { type: 'button', onclick: () => confirm('Make a new Source key? The encoder must be updated, and the current Source is cut.') && act('POST', `/api/events/${ev.id}/regenerate-key`) }, 'New key'),
                ),
                h('h3', 'Settings'),
                h('label.check', auto, ' Auto-start (go live when the Source arrives, no button)'),
                h('label', 'Programme audio bitrate ', bitrate, h('span.muted.small', ' (Rooms restart to apply)')),
                h('div.row', h('button.small.danger', { type: 'button', onclick: () => confirm(`Delete "${ev.name}" and all its Rooms?`) && act('DELETE', `/api/events/${ev.id}`) }, 'Delete Event')),
            ),
            h('div', video, h('div.row', watchBtn)),
        ),
    );
}

function renderAddRoom(ev) {
    const lang = h('input', { type: 'text', placeholder: 'Language, e.g. Hindi', maxlength: 60, required: true });
    return h('form.card.add-room', {
        onsubmit: async (e) => {
            e.preventDefault();
            await act('POST', `/api/events/${ev.id}/rooms`, { language: lang.value });
            lang.value = '';
        },
    }, h('h3', 'Add a language Room'), lang, h('button.primary', { type: 'submit' }, 'Add Room'));
}

function renderRoom(ev, room) {
    const link = `${location.origin}/t/${room.token}`;
    const head = h('div.room-state');
    const srcGain = h('span');
    const prog = h('span');
    watch(`room-${room.id}`, (s) => {
        const r = s.events.find((e) => e.id === ev.id)?.rooms.find((x) => x.id === room.id);
        if (!r) return;
        const m = r.mixer;
        fill(head, 
            r.programmeLive ? h('span.pill.live', 'Programme live') : m ? h('span.pill.warn', { title: m.error ?? '' }, `Mixer: ${m.state}`) : h('span.pill', 'Not running'),
            m?.restarts ? h('span.pill.warn', { title: m.error ?? '' }, `${m.restarts} restarts`) : null,
        );
        fill(srcGain, h('span.label', 'Source level'), m?.sourceGainDb !== null && m?.sourceGainDb !== undefined ? `${m.sourceGainDb.toFixed(1)} dB · ${m.duckState?.replace('_', ' ')}` : '–');
        fill(prog, h('span.label', 'Programme'), meter(m?.programmePeakDb ?? null, 'Programme peak'), ` ${db(m?.programmePeakDb ?? null)}`);
    });

    const people = h('ul.people');
    watch(`people-${room.id}`, (s) => {
        const r = s.events.find((e) => e.id === ev.id)?.rooms.find((x) => x.id === room.id);
        if (!r) return;
        fill(people, 
            ...(r.translators.length === 0 ? [h('li.muted', 'No Translators connected. Send them the link above.')] : []),
            ...r.translators.map((t) => {
                const onAir = t.id === r.onAir;
                return h('li',
                    onAir ? h('span.badge.onair', 'on-air') : h('span.badge', 'standby'),
                    ` ${t.name} `,
                    meter(t.peakDb, 'Voice after auto-gain and noise suppression'),
                    h('span.muted.small', ` ${db(t.peakDb)}${t.gainDb !== null ? ` · +${t.gainDb} dB` : ''}`),
                    !t.connected ? h('span.pill.warn', 'page closed') : null,
                    !t.publishing ? h('span.pill.warn', 'no audio') : null,
                    t.muted ? h('span.pill', 'muted') : null,
                    !onAir ? h('button.small', { type: 'button', disabled: !t.publishing, onclick: () => act('POST', `/api/rooms/${room.id}/take`, { sessionId: t.id }) }, 'Put on-air') : null,
                );
            }),
        );
    });

    const audio = h('audio', { controls: true });
    const listen = h('button.small', {
        type: 'button',
        onclick: () => {
            if (hls) {
                hls.destroy();
                hls = null;
                audio.removeAttribute('src');
                document.querySelectorAll('.listen-on').forEach((b) => b.classList.remove('listen-on'));
                return;
            }
            const url = `/media/producer/hls/${room.id}/index.m3u8`;
            if (window.Hls?.isSupported()) {
                hls = new window.Hls({ liveSyncDurationCount: 2 });
                hls.loadSource(url);
                hls.attachMedia(audio);
            } else audio.src = url;
            audio.play().catch(() => {});
            listen.classList.add('listen-on');
        },
    }, 'Listen');

    return h('article.card.room', { dataset: { room: room.id } },
        h('div.row.spread',
            h('h2', h('input.lang', {
                type: 'text', value: room.language, maxlength: 60,
                onchange: (e) => act('PATCH', `/api/rooms/${room.id}`, { language: e.target.value }),
            })),
            head,
        ),
        h('div.kv', h('span', 'Translator link'), h('code.secret', link), copyButton(link)),
        h('div.row',
            h('button.small', { type: 'button', onclick: () => confirm('Make a new Translator link? Connected Translators are disconnected.') && act('POST', `/api/rooms/${room.id}/regenerate-link`) }, 'New link'),
            listen, audio,
        ),
        h('div.levels', srcGain, prog),
        h('h3', 'Translators'),
        people,
        renderDestinations(room),
        renderSettings(ev, room),
        panel(`chat-${room.id}`, 'chat-box', true,
            h('summary', 'Chat'),
            h('div.chat', { dataset: { chat: room.id } }),
            chatForm(room.id),
        ),
        h('div.row', h('button.small.danger', { type: 'button', onclick: () => confirm(`Delete the ${room.language} Room?`) && act('DELETE', `/api/rooms/${room.id}`) }, 'Delete Room')),
    );
}

function chatForm(roomId) {
    const input = h('input', { type: 'text', maxlength: 500, placeholder: 'Message this Room' });
    return h('form.row', {
        onsubmit: (e) => {
            e.preventDefault();
            if (input.value.trim()) ws.send({ t: 'chat', roomId, text: input.value });
            input.value = '';
        },
    }, input, h('button', { type: 'submit' }, 'Send'));
}

function renderChat(roomId) {
    const box = app.querySelector(`[data-chat="${roomId}"]`);
    if (!box) return;
    fill(box, ...(chats.get(roomId) ?? []).map((m) => h(`div.msg.${m.role}`, h('span.muted', `${time(m.ts)} `), h('b', m.from), ` ${m.text}`)));
    box.scrollTop = box.scrollHeight;
}

function renderDestinations(room) {
    const list = h('ul.dests');
    const rows = room.destinations.map((d) => {
        const st = h('span');
        watch(`dest-${d.id}`, (s) => {
            const cur = s.events.flatMap((e) => e.rooms).find((r) => r.id === room.id)?.destinations.find((x) => x.id === d.id);
            const status = cur?.status;
            fill(st, 
                !d.enabled ? h('span.pill', 'off')
                    : !status ? h('span.pill', 'idle')
                    : status.state === 'forwarding' ? h('span.pill.ok', `sending · ${bytes(status.bytes)}`)
                    : h('span.pill.bad', { title: status.lastError }, status.state === 'error' ? `error: ${status.lastError.slice(0, 60)}` : status.state),
            );
        });
        return h('li',
            h('input', { type: 'checkbox', checked: d.enabled, title: 'Enabled', onchange: (e) => act('PATCH', `/api/destinations/${d.id}`, { enabled: e.target.checked }) }),
            h('b', d.name), h('span.muted.small', ` ${d.kind.toUpperCase()} ${d.url}`), st,
            h('button.small.danger', { type: 'button', onclick: () => confirm(`Remove Destination ${d.name}?`) && act('DELETE', `/api/destinations/${d.id}`) }, 'Remove'),
        );
    });
    fill(list, ...rows);

    const kind = h('select', h('option', { value: 'rtmp' }, 'RTMP'), h('option', { value: 'srt' }, 'SRT'));
    const name = h('input', { type: 'text', placeholder: 'Name (e.g. YouTube)', maxlength: 100, required: true });
    const url = h('input', { type: 'text', placeholder: 'rtmp://a.rtmp.youtube.com/live2', required: true });
    const key = h('input', { type: 'password', placeholder: 'Stream key', autocomplete: 'off' });
    kind.onchange = () => {
        key.hidden = kind.value === 'srt';
        url.placeholder = kind.value === 'srt' ? 'srt://host:port?streamid=…' : 'rtmp://a.rtmp.youtube.com/live2';
    };
    const form = h('form.dest-form', {
        onsubmit: async (e) => {
            e.preventDefault();
            await act('POST', `/api/rooms/${room.id}/destinations`, { name: name.value, kind: kind.value, url: url.value, streamKey: kind.value === 'rtmp' ? key.value : '' });
        },
    }, kind, name, url, key, h('button', { type: 'submit' }, 'Add'));
    return h('div', h('h3', 'Destinations'), list, form);
}

function renderSettings(ev, room) {
    const inputs = [];
    const send = debounce(async (change) => {
        try {
            await api('PATCH', `/api/rooms/${room.id}/settings`, change);
        } catch (e) {
            toast(e.message);
        }
    }, 150);
    const groups = config.audioSchema.groups.map((g) =>
        h('fieldset', h('legend', g.title),
            g.fields.map((f) => {
                if (f.type === 'bool') {
                    const cb = h('input', { type: 'checkbox', checked: room.settings[f.key], onchange: (e) => send({ [f.key]: e.target.checked }) });
                    inputs.push([f, cb]);
                    return h('label.check', cb, ` ${f.label}`);
                }
                const out = h('output', `${room.settings[f.key]} ${f.unit}`);
                const range = h('input', {
                    type: 'range', min: f.min, max: f.max, step: f.step, value: room.settings[f.key],
                    oninput: (e) => {
                        out.textContent = `${e.target.value} ${f.unit}`;
                        send({ [f.key]: Number(e.target.value) });
                    },
                });
                inputs.push([f, range, out]);
                return h('label.slider', h('span', f.label), range, out);
            })));
    watch(`settings-${room.id}`, (s) => {
        const r = s.events.find((e) => e.id === ev.id)?.rooms.find((x) => x.id === room.id);
        if (!r) return;
        for (const [f, input, out] of inputs) {
            if (document.activeElement === input) continue;
            if (f.type === 'bool') input.checked = r.settings[f.key];
            else {
                input.value = r.settings[f.key];
                out.textContent = `${r.settings[f.key]} ${f.unit}`;
            }
        }
    });
    return panel(`settings-${room.id}`, 'settings', false,
        h('summary', 'Audio settings (live)'),
        groups,
        h('button.small', { type: 'button', onclick: () => confirm('Reset this Room to the default Audio settings?') && act('POST', `/api/rooms/${room.id}/settings/reset`) }, 'Reset to defaults'),
    );
}

function debounce(fn, ms) {
    let t;
    let pending = {};
    return (change) => {
        pending = { ...pending, ...change };
        clearTimeout(t);
        t = setTimeout(() => {
            const c = pending;
            pending = {};
            fn(c);
        }, ms);
    };
}

async function act(method, url, body) {
    try {
        return await api(method, url, body);
    } catch (e) {
        toast(e.message);
    }
}

main();
