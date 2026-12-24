// Producer dashboard. The page is rebuilt only when the structure (Events, Rooms,
// Translators, Destinations) changes; meters and states are updated in place twice a
// second, so inputs and sliders keep their focus while live.
import { h, fill, api, bytes, confirmDialog, copyIconButton, db, deleteButton, editButton, maskSecrets, meter, passwordField, secretValue, socket, soundButton, time, toast } from './util.js';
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
// The RTMP or SRT tab of each Event's Source card. It follows the encoder: when the
// protocol in use changes the card switches to it, and until then a tab picked by hand stays.
const sourceTab = new Map(); // event id → 'rtmp' | 'srt'
const sourceInUse = new Map(); // event id → protocol the encoder was last seen using
let previewPlayer = null;

// The Programme the Producer is listening to. Its player lives outside the page, so a
// re-render does not cut the sound.
const monitor = { roomId: null, audio: new Audio(), hls: null };
const listenSlots = new Map(); // room id → the element holding its speaker button

function paintListen() {
    for (const [roomId, slot] of listenSlots) {
        fill(slot, soundButton(monitor.roomId === roomId, 'the Programme', () => (monitor.roomId === roomId ? stopListening() : listenTo(roomId))));
    }
}

function stopListening() {
    monitor.hls?.destroy();
    monitor.hls = null;
    monitor.roomId = null;
    monitor.audio.pause();
    monitor.audio.removeAttribute('src');
    paintListen();
}

function listenTo(roomId) {
    stopListening();
    monitor.roomId = roomId;
    const failed = () => {
        stopListening();
        toast('Could not play the Programme. Is it running?');
    };
    const url = `/media/producer/hls/${roomId}/index.m3u8`;
    if (window.Hls?.isSupported()) {
        monitor.hls = new window.Hls({ liveSyncDurationCount: 2 });
        monitor.hls.on(window.Hls.Events.ERROR, (_, e) => e.fatal && failed());
        monitor.hls.loadSource(url);
        monitor.hls.attachMedia(monitor.audio);
    } else monitor.audio.src = url;
    monitor.audio.play().catch(() => {});
    paintListen();
}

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
            hasPassword ? passwordField(pw) : h('p', 'No password is set yet. Set KONRYU_PASSWORD or run `npm run set-password` on the server.'),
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
    listenSlots.clear();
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
        h('button.tab.add', { type: 'button', onclick: () => eventForm() }, '+ Event'),
    );
    watch('tabs', (s) => {
        for (const dot of /** @type {NodeListOf<HTMLElement>} */ (tabs.querySelectorAll('.dot'))) {
            const e = s.events.find((x) => String(x.id) === dot.dataset.ev);
            dot.className = `dot ${e?.sending ? 'live' : e?.sourceReady ? 'ready' : ''}`;
        }
    });
    if (!ev) {
        stopListening();
        fill(app, h('div.card.notice', h('h2', 'No Events yet'), h('p', 'Create an Event to get a Source address and add language Rooms.'), h('button.primary', { onclick: () => eventForm() }, 'New Event')));
        return;
    }
    fill(app, renderEvent(ev), h('section.rooms', ev.rooms.map((r) => renderRoom(ev, r)), renderAddRoom(ev)));
    for (const r of ev.rooms) renderChat(r.id);
    // A Room that is no longer on the page has no button to mute it with.
    if (monitor.roomId !== null && !listenSlots.has(monitor.roomId)) stopListening();
    else paintListen();
}

// The popup that creates an Event, or edits `ev`. Nothing changes until it is saved.
function eventForm(ev) {
    const name = h('input', { type: 'text', placeholder: 'Event name', maxlength: 100, required: true });
    name.value = ev?.name ?? '';
    const auto = h('input', { type: 'checkbox', checked: !!ev?.autoStart });
    const bitrate = h('select', config.bitrates.map((b) => h('option', { value: b }, `${b / 1000} kbps`)));
    bitrate.value = String(ev?.audioBitrate ?? 256000);

    // While Programmes are being sent, a new bitrate restarts the Rooms, and turning
    // Auto-start off stops them unless Go live was pressed.
    const sending = () => ev && snap.events.find((e) => e.id === ev.id && e.sending);
    const stops = () => !!sending()?.autoStart && !sending().live && !auto.checked;
    const saveLabel = () => {
        if (!ev) return 'Create';
        if (key.marked) return 'Save'; // the Programmes stop until the encoder has the new key
        const now = sending();
        return now && !stops() && Number(bitrate.value) !== now.audioBitrate ? 'Save & restart' : 'Save';
    };
    const save = h('button.primary', { type: 'submit' }, 'Create');
    const key = regenerateField('Stream key', 'Regenerate key', 'Keep current key',
        'A new key is made when you save. Your encoder then needs it.', () => (save.textContent = saveLabel()));
    save.textContent = saveLabel();

    const dlg = h('dialog',
        { onclose: () => dlg.remove() },
        h('form', {
            method: 'dialog',
            onchange: () => (save.textContent = saveLabel()),
            onsubmit: async (e) => {
                e.preventDefault();
                // The Event may have started sending since the button was labelled.
                if (save.textContent !== saveLabel()) return (save.textContent = saveLabel());
                if (stops() && !(await confirmDialog({ title: 'Turn off Auto-start?', message: `All Programmes of "${ev.name}" stop.`, confirmLabel: 'Turn off' }))) return;
                if (key.marked && !(await confirmDialog({ title: 'Regenerate stream key?', message: `The current Source of "${ev.name}" is cut, and the encoder needs the new key.`, confirmLabel: 'Regenerate' }))) return;
                const body = { name: name.value, autoStart: auto.checked, audioBitrate: Number(bitrate.value) };
                try {
                    if (ev) {
                        await api('PATCH', `/api/events/${ev.id}`, body);
                        if (key.marked) await api('POST', `/api/events/${ev.id}/regenerate-key`);
                    } else {
                        selected = (await api('POST', '/api/events', body)).id;
                        localStorage.setItem('konryu.event', String(selected));
                    }
                    dlg.close();
                } catch (err) {
                    toast(err.message);
                }
            },
        },
            h('h2', ev ? 'Edit Event' : 'New Event'),
            h('label', 'Name', name),
            h('label.check', auto, 'Auto-start: go live as soon as the Source arrives'),
            h('label', 'Programme audio bitrate', bitrate),
            ev && key.el,
            h('div.row', h('button.ghost', { type: 'button', onclick: () => dlg.close() }, 'Cancel'), save),
        ));
    document.body.append(dlg);
    dlg.showModal();
    name.focus();
}

// A field of an edit popup that marks a secret to be made anew when the popup is saved.
function regenerateField(label, mark, unmark, note, onChange) {
    const noteEl = h('span.muted.small', { hidden: true }, note);
    const button = h('button.small', {
        type: 'button',
        onclick: () => {
            field.marked = !field.marked;
            button.textContent = field.marked ? unmark : mark;
            noteEl.hidden = !field.marked;
            onChange?.();
        },
    }, mark);
    const field = { marked: false, el: h('div.field', h('span', label), button, noteEl) };
    return field;
}

// The popup that edits a Room. Nothing changes until it is saved.
function roomForm(room) {
    const language = h('input', { type: 'text', maxlength: 60, required: true });
    language.value = room.language;
    const link = regenerateField('Translator link', 'Regenerate link', 'Keep current link',
        'A new link is made when you save. Send it to your Translators.');

    const dlg = h('dialog',
        { onclose: () => dlg.remove() },
        h('form', {
            method: 'dialog',
            onsubmit: async (e) => {
                e.preventDefault();
                if (link.marked && !(await confirmDialog({ title: 'Regenerate Translator link?', message: 'The old link stops working, and connected Translators are disconnected.', confirmLabel: 'Regenerate' }))) return;
                try {
                    await api('PATCH', `/api/rooms/${room.id}`, { language: language.value });
                    if (link.marked) await api('POST', `/api/rooms/${room.id}/regenerate-link`);
                    dlg.close();
                } catch (err) {
                    toast(err.message);
                }
            },
        },
            h('h2', 'Edit Room'),
            h('label', 'Language', language),
            link.el,
            h('div.row', h('button.ghost', { type: 'button', onclick: () => dlg.close() }, 'Cancel'), h('button.primary', { type: 'submit' }, 'Save')),
        ));
    document.body.append(dlg);
    dlg.showModal();
    language.focus();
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
          ? h('button.golive', { type: 'button', onclick: async () => (await confirmDialog({ title: 'End the Event?', message: `All Programmes of "${ev.name}" stop.`, confirmLabel: 'End' })) && act('POST', `/api/events/${ev.id}/live`, { live: false }) }, 'End')
          : h('button.golive', { type: 'button', onclick: () => act('POST', `/api/events/${ev.id}/live`, { live: true }) }, 'Go live');

    const video = h('video', { autoplay: true, playsInline: true, controls: !!previewPlayer, muted: true });
    const watchBtn = h('button', {
        type: 'button',
        onclick: () => {
            if (previewPlayer) {
                previewPlayer.stop();
                previewPlayer = null;
                video.srcObject = null;
                video.controls = false;
                screen.classList.remove('watching');
                watchBtn.textContent = 'Watch Preview';
                return;
            }
            previewPlayer = new WhepPlayer(`/media/producer/whep/${ev.id}`, video, () => {});
            previewPlayer.start();
            video.controls = true;
            screen.classList.add('watching');
            watchBtn.textContent = 'Stop Preview';
        },
    }, previewPlayer ? 'Stop Preview' : 'Watch Preview');
    const screen = h(`div.screen${previewPlayer ? '.watching' : ''}`, video, watchBtn);

    return h('section.card.event',
        h('div.row.spread.ev-head',
            h('div.row.title',
                h('h2', ev.name),
                editButton('Edit Event', () => eventForm(ev)),
                deleteButton('Delete Event', async () => (await confirmDialog({ title: 'Delete Event?', message: `"${ev.name}" and all its Rooms are deleted.`, confirmLabel: 'Delete' })) && act('DELETE', `/api/events/${ev.id}`)),
            ),
            h('div.row', status, goLive),
        ),
        h('div.ev-body',
            h('div',
                renderSource(ev),
                h('p.muted.small.ev-summary', `Auto-start ${ev.autoStart ? 'on' : 'off'} · Programme audio ${ev.audioBitrate / 1000} kbps`),
            ),
            screen,
        ),
    );
}

// "Publish to this input": one protocol at a time, as rows of label, value and copy.
function renderSource(ev) {
    const { srt, rtmpServer, rtmpKey } = ev.ingest;
    const [, host, port, streamId] = srt.match(/^srt:\/\/(.*):(\d+)\?streamid=(.*)$/);
    const row = (label, value, primary) => {
        const noun = label.replace(/^(Server|Full|Host|Port|Stream)/, (w) => w.toLowerCase());
        return h('div.kv', h('span', label), secretValue(h('code'), value, [rtmpKey], noun), copyIconButton(value, noun, primary));
    };
    const rows = {
        rtmp: () => [row('Server URL', rtmpServer), row('Stream key', rtmpKey), row('Full URL', `${rtmpServer}/${rtmpKey}`, true)],
        srt: () => [row('Host', host), row('Port', port), row('Stream ID', streamId), row('Full URL', srt, true)],
    };
    const box = h('div');
    const draw = () => {
        const mode = sourceTab.get(ev.id) ?? 'rtmp';
        const tabButtons = Object.keys(rows).map((m) => h(`button${m === mode ? '.active' : ''}`, {
            type: 'button', role: 'tab', 'aria-selected': String(m === mode),
            onclick: () => {
                sourceTab.set(ev.id, m);
                draw();
            },
        }, sourceInUse.get(ev.id) === m && h('span.dot', { title: 'The encoder is sending this way' }), m.toUpperCase()));
        fill(box,
            h('div.row.spread.source-head', h('h3', 'Source'), h('div.seg', { role: 'tablist', 'aria-label': 'Input mode' }, tabButtons)),
            h('p.muted', 'Send the Event from your encoder to this input. Use H.264 video with AAC audio.'),
            ...rows[mode](),
        );
    };
    watch(`source-${ev.id}`, (s) => {
        const inUse = s.events.find((e) => e.id === ev.id)?.sourceMode ?? null;
        if (inUse === (sourceInUse.get(ev.id) ?? null)) return;
        sourceInUse.set(ev.id, inUse);
        if (inUse) sourceTab.set(ev.id, inUse);
        draw();
    });
    draw();
    return box;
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
    const srcGain = h('div.level');
    const progMeter = h('span.meter-slot');
    const progValue = h('span.value');
    const listen = h('span');
    listenSlots.set(room.id, listen);
    const prog = h('div.level.programme', h('span.label', 'Programme'), progMeter, progValue, listen);
    watch(`room-${room.id}`, (s) => {
        const r = s.events.find((e) => e.id === ev.id)?.rooms.find((x) => x.id === room.id);
        if (!r) return;
        const m = r.mixer;
        fill(head, 
            r.programmeLive ? h('span.pill.live', 'Programme live') : m ? h('span.pill.warn', { title: m.error ?? '' }, `Mixer: ${m.state}`) : h('span.pill', 'Not running'),
            m?.restarts ? h('span.pill.warn', { title: m.error ?? '' }, `${m.restarts} restarts`) : null,
        );
        fill(srcGain, h('span.label', 'Source level'), h('span.wide', m?.sourceGainDb !== null && m?.sourceGainDb !== undefined ? `${m.sourceGainDb.toFixed(1)} dB · ${m.duckState?.replace('_', ' ')}` : '–'));
        fill(progMeter, meter(m?.programmePeakDb ?? null, 'Programme peak'));
        progValue.textContent = db(m?.programmePeakDb ?? null);
    });

    const people = h('ul.people');
    watch(`people-${room.id}`, (s) => {
        const r = s.events.find((e) => e.id === ev.id)?.rooms.find((x) => x.id === room.id);
        if (!r) return;
        fill(people, 
            ...(r.translators.length === 0 ? [h('li.empty', 'No Translators connected. Send them the link above.')] : []),
            ...r.translators.map((t) => {
                const onAir = t.id === r.onAir;
                return h('li',
                    h('div.who',
                        onAir ? h('span.badge.onair', 'on-air') : h('span.badge', 'standby'),
                        h('span.name', t.name),
                        !t.connected ? h('span.pill.warn', 'page closed') : null,
                        !t.publishing ? h('span.pill.warn', 'no audio') : null,
                        t.muted ? h('span.pill', 'muted') : null,
                        !onAir ? h('button.small', { type: 'button', disabled: !t.publishing, onclick: () => act('POST', `/api/rooms/${room.id}/take`, { sessionId: t.id }) }, 'Put on-air') : null,
                    ),
                    h('div.signal',
                        meter(t.peakDb, 'Voice after auto-gain and noise suppression'),
                        h('span.value', `${db(t.peakDb)}${t.gainDb !== null ? ` · +${t.gainDb} dB` : ''}`),
                    ),
                );
            }),
        );
    });

    return h('article.card.room', { dataset: { room: room.id } },
        h('div.row.spread.room-head',
            h('div.row.title',
                h('h2', room.language),
                editButton('Edit Room', () => roomForm(room)),
                deleteButton('Delete Room', async () => (await confirmDialog({ title: 'Delete Room?', message: `The ${room.language} Room and its Destinations are deleted.`, confirmLabel: 'Delete' })) && act('DELETE', `/api/rooms/${room.id}`)),
            ),
            head,
        ),
        h('div',
            h('div.kv', h('span', 'Translator link'), secretValue(h('code'), link, [room.token], 'Translator link'), copyIconButton(link, 'Translator link', true)),
            h('div.levels', srcGain, prog),
        ),
        h('div', h('h3', 'Translators'), people),
        renderDestinations(room),
        renderSettings(ev, room),
        panel(`chat-${room.id}`, 'chat-box', true,
            h('summary', 'Chat'),
            h('div.chat', { dataset: { chat: room.id } }),
            chatForm(room.id),
        ),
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
        // An SRT URL carries its passphrase and stream ID in the query.
        const secrets = Array.from(d.url.matchAll(/[?&](?:passphrase|streamid)=([^&]+)/g), (m) => m[1]);
        watch(`dest-${d.id}`, (s) => {
            const cur = s.events.flatMap((e) => e.rooms).find((r) => r.id === room.id)?.destinations.find((x) => x.id === d.id);
            const status = cur?.status;
            fill(st, 
                !d.enabled ? h('span.pill', 'off')
                    : !status ? h('span.pill', 'idle')
                    : status.state === 'forwarding' ? h('span.pill.ok', `sending · ${bytes(status.bytes)}`)
                    : h('span.pill.bad', { title: maskSecrets(status.lastError, [...secrets, d.streamKey]) }, status.state === 'error' ? `error: ${maskSecrets(status.lastError, [...secrets, d.streamKey]).slice(0, 60)}` : status.state),
            );
        });
        return h('li',
            h('input', { type: 'checkbox', checked: d.enabled, title: 'Enabled', onchange: (e) => act('PATCH', `/api/destinations/${d.id}`, { enabled: e.target.checked }) }),
            h('div.dest-info', h('b', d.name), secretValue(h('span.url', { title: maskSecrets(d.url, secrets) }), `${d.kind.toUpperCase()} · ${d.url}`, secrets, 'URL secrets'), st),
            deleteButton('Remove Destination', async () => (await confirmDialog({ title: 'Remove Destination?', message: `"${d.name}" stops receiving the Programme.`, confirmLabel: 'Remove' })) && act('DELETE', `/api/destinations/${d.id}`)),
        );
    });
    fill(list, ...(rows.length ? rows : [h('li.empty', 'No Destinations yet.')]));

    const kind = h('select', h('option', { value: 'rtmp' }, 'RTMP'), h('option', { value: 'srt' }, 'SRT'));
    const name = h('input', { type: 'text', placeholder: 'Name (e.g. YouTube)', maxlength: 100, required: true });
    const url = h('input', { type: 'text', placeholder: 'rtmp://a.rtmp.youtube.com/live2', required: true });
    const key = h('input', { type: 'password', placeholder: 'Stream key', autocomplete: 'off' });
    const keyField = passwordField(key, 'stream key');
    kind.onchange = () => {
        keyField.hidden = kind.value === 'srt';
        url.placeholder = kind.value === 'srt' ? 'srt://host:port?streamid=…' : 'rtmp://a.rtmp.youtube.com/live2';
    };
    const form = h('form.dest-form', {
        onsubmit: async (e) => {
            e.preventDefault();
            await act('POST', `/api/rooms/${room.id}/destinations`, { name: name.value, kind: kind.value, url: url.value, streamKey: kind.value === 'rtmp' ? key.value : '' });
        },
    }, kind, name, url, keyField, h('button', { type: 'submit' }, 'Add'));
    const add = panel(`dest-${room.id}`, 'add-dest', !room.destinations.length, h('summary', 'Add Destination'), form);
    return h('div', h('h3', 'Destinations'), list, add);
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
        h('button.small', { type: 'button', onclick: async () => (await confirmDialog({ title: 'Reset Audio settings?', message: 'This Room goes back to the default Audio settings.', confirmLabel: 'Reset' })) && act('POST', `/api/rooms/${room.id}/settings/reset`) }, 'Reset to defaults'),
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
