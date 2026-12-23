// Translator page: join a Room by its link, watch the Preview, speak over WHIP.
import { h, fill, api, db, meter, socket, time, toast } from './util.js';
import { WhepPlayer, WhipPublisher, micConstraints, peakMeter } from './rtc.js';

const token = location.pathname.split('/').pop();
const app = document.getElementById('app');
const conn = document.getElementById('conn');
const SESSION_KEY = `konryu.session.${token}`;
const NAME_KEY = 'konryu.name';
const MIC_KEY = 'konryu.mic';

let info;
let ws;
let sessionId = sessionStorage.getItem(SESSION_KEY);
let state = null;
let chat = [];
let mic = null; // MediaStream
let publisher = null;
let player = null;
let stopLocalMeter = null;
let localPeak = -120;
let micState = 'off';
let previewState = 'off';
let coughing = false;

async function main() {
    try {
        info = await api('GET', `/api/t/${encodeURIComponent(token)}`);
    } catch (e) {
        fill(app, h('div.card.notice', h('h2', 'Link not valid'), h('p', e.message)));
        conn.textContent = '';
        return;
    }
    document.getElementById('where').textContent = `${info.event} · ${info.language}`;
    document.title = `${info.language} · Konryu`;
    if (sessionId) join(localStorage.getItem(NAME_KEY) ?? 'Translator');
    else renderJoin();
}

function renderJoin() {
    conn.textContent = '';
    const name = h('input', { type: 'text', maxlength: 60, placeholder: 'Your name', value: localStorage.getItem(NAME_KEY) ?? '', required: true });
    const phones = h('input', { type: 'checkbox', id: 'phones' });
    const form = h('form.card.join', {
        onsubmit: (e) => {
            e.preventDefault();
            if (!phones.checked) return toast('Please use headphones: speakers would be picked up by your mic and heard twice.');
            localStorage.setItem(NAME_KEY, name.value.trim());
            join(name.value.trim());
        },
    },
        h('h2', `Translate into ${info.language}`),
        h('p.lead', info.event),
        h('label', 'Name', name),
        h('label.check', phones, 'I am wearing headphones'),
        h('p.muted.small', 'Your browser will ask for your microphone. Keep your own noise suppression and auto-gain off; konryu handles both.'),
        h('button.primary', { type: 'submit' }, 'Join'),
    );
    fill(app, form);
    name.focus();
}

function join(name) {
    ws = socket(`/ws/translator?room=${encodeURIComponent(token)}`, {
        onOpen: (sock) => sock.send(JSON.stringify({ t: 'hello', name, resume: sessionId ?? undefined })),
        onState: (s) => {
            conn.textContent = s === 'open' ? 'Connected' : 'Reconnecting…';
            conn.className = `pill ${s === 'open' ? 'ok' : 'warn'}`;
        },
        onMessage,
    });
    renderRoom();
}

function onMessage(m) {
    if (m.t === 'welcome') {
        const resumed = m.sessionId === sessionId;
        sessionId = m.sessionId;
        sessionStorage.setItem(SESSION_KEY, sessionId);
        if (!resumed) {
            // A new session means new media URLs: start over.
            publisher?.stop();
            publisher = null;
        }
        if (!publisher) startMedia();
    } else if (m.t === 'state') {
        state = m;
        renderStatus();
    } else if (m.t === 'chatHistory') {
        chat = m.messages;
        renderChat();
    } else if (m.t === 'chat') {
        chat.push(m.msg);
        renderChat();
    } else if (m.t === 'kicked') {
        stopMedia();
        ws.close();
        sessionStorage.removeItem(SESSION_KEY);
        fill(app, h('div.card.notice', h('h2', 'Disconnected'), h('p', 'The Producer closed this Room link. Ask them for the new link.')));
    } else if (m.t === 'error') {
        toast(m.message);
    }
}

// ---- media ----

async function startMedia() {
    // Preview: the Source as Translators see and hear it.
    player?.stop();
    const video = document.getElementById('preview');
    player = new WhepPlayer(`/media/whep/${token}/${sessionId}`, video, (s) => {
        previewState = s;
        renderStatus();
    });
    player.start();
    await startMic(localStorage.getItem(MIC_KEY));
}

async function startMic(deviceId) {
    try {
        const stream = await navigator.mediaDevices.getUserMedia(micConstraints(deviceId));
        mic?.getTracks().forEach((t) => t.stop());
        mic = stream;
        stopLocalMeter?.();
        stopLocalMeter = peakMeter(mic, (p) => (localPeak = p));
        if (publisher) publisher.replaceStream(mic);
        else {
            publisher = new WhipPublisher(`/media/whip/${token}/${sessionId}`, mic, (s, err) => {
                micState = s;
                if (err) console.warn(err);
                renderStatus();
            });
            publisher.start();
        }
        await fillMics();
    } catch (e) {
        micState = 'blocked';
        renderStatus();
        toast(`Microphone: ${e.message}`);
    }
}

function stopMedia() {
    publisher?.stop();
    player?.stop();
    stopLocalMeter?.();
    mic?.getTracks().forEach((t) => t.stop());
    publisher = player = mic = null;
}

async function fillMics() {
    const sel = document.getElementById('mic');
    if (!sel) return;
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const current = mic?.getAudioTracks()[0]?.getSettings().deviceId;
    fill(sel, ...devices.map((d, i) => h('option', { value: d.deviceId, selected: d.deviceId === current }, d.label || `Microphone ${i + 1}`)));
}

// ---- view ----

function renderRoom() {
    const video = h('video', { id: 'preview', autoplay: true, playsInline: true, controls: true });
    const micSel = h('select', { id: 'mic', onchange: (e) => {
        localStorage.setItem(MIC_KEY, e.target.value);
        startMic(e.target.value);
    } });
    const cough = h('button.cough', { id: 'cough', type: 'button', title: 'Hold to mute your mic (or hold the M key)' }, 'Hold to cough', h('kbd', 'M'));
    const setCough = (on) => {
        if (coughing === on) return;
        coughing = on;
        cough.classList.toggle('active', on);
        ws.send({ t: 'mute', on });
    };
    cough.addEventListener('pointerdown', () => setCough(true));
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) cough.addEventListener(ev, () => setCough(false));
    window.addEventListener('keydown', (e) => e.key === 'm' && !e.repeat && document.activeElement?.tagName !== 'INPUT' && setCough(true));
    window.addEventListener('keyup', (e) => e.key === 'm' && setCough(false));

    const chatInput = h('input', { type: 'text', maxlength: 500, placeholder: 'Message the Producer and your partner' });
    fill(app, 
        h('section.tr-grid',
            h('div.card.preview-card', video, h('span.muted', { id: 'previewState' })),
            h('div.card.status-card',
                h('div', { id: 'onair' }),
                h('div.levels',
                    h('div.level', h('span.label', 'Your mic'), h('span', { id: 'localMeter', className: 'meter-slot' }), h('span.value', { id: 'localDb' }), h('span.note', { id: 'micState' })),
                    h('div.level', h('span.label', 'Heard by server'), h('span', { id: 'serverMeter', className: 'meter-slot' }), h('span.value', { id: 'serverDb' }), h('span.note', { id: 'serverGain' })),
                ),
                h('label', 'Microphone', micSel),
                cough,
                h('div', h('h3', 'In this Room'), h('ul.people', { id: 'people' })),
            ),
            h('div.card.chat-card',
                h('h3', 'Chat'),
                h('div.chat', { id: 'chat' }),
                h('form.row', { onsubmit: (e) => {
                    e.preventDefault();
                    if (chatInput.value.trim()) ws.send({ t: 'chat', text: chatInput.value });
                    chatInput.value = '';
                } }, chatInput, h('button', { type: 'submit' }, 'Send')),
            ),
        ),
    );
    setInterval(() => {
        const el = document.getElementById('localMeter');
        if (!el) return;
        fill(el, meter(localPeak, 'Your mic'));
        document.getElementById('localDb').textContent = db(localPeak);
    }, 100);
    renderChat();
}

function renderStatus() {
    if (!state || !document.getElementById('onair')) return;
    const me = state.translators.find((t) => t.id === sessionId);
    const onAir = state.onAir === sessionId;
    const onAirName = state.translators.find((t) => t.id === state.onAir)?.name;
    let banner;
    if (!state.sourceReady) banner = h('div.banner.idle', 'Waiting for the programme to start');
    else if (onAir) banner = h('div.banner.onair', 'ON AIR', !state.sending ? h('small', ' (rehearsal: not being broadcast yet)') : null);
    else
        banner = h('div.banner.standby', 'Standby',
            onAirName ? h('small', `${onAirName} is on-air`) : h('small', 'No one is on-air'),
            h('button.primary', { type: 'button', onclick: () => ws.send({ t: 'take' }), disabled: !me?.publishing }, 'Take'));
    fill(document.getElementById('onair'), banner);
    fill(document.getElementById('serverMeter'), meter(me?.peakDb ?? null, 'After auto-gain and noise suppression'));
    document.getElementById('serverDb').textContent = db(me?.peakDb ?? null);
    document.getElementById('serverGain').textContent = me?.gainDb !== null && me?.gainDb !== undefined ? `gain +${me.gainDb} dB` : '';
    const micText = { connected: me?.publishing ? 'sending' : 'connecting…', connecting: 'connecting…', blocked: 'blocked: allow the microphone', error: 'retrying…' }[micState] ?? micState;
    document.getElementById('micState').textContent = micText;
    document.getElementById('previewState').textContent = previewState === 'connected' ? '' : `Preview: ${previewState}`;
    fill(document.getElementById('people'), 
        ...state.translators.map((t) =>
            h('li', t.id === state.onAir ? h('span.badge.onair', 'on-air') : h('span.badge', 'standby'), h('span', `${t.name}${t.id === sessionId ? ' (you)' : ''}`),
                !t.publishing ? h('span.muted', ' · no audio') : null, t.muted ? h('span.muted', ' · muted') : null)),
    );
}

function renderChat() {
    const box = document.getElementById('chat');
    if (!box) return;
    fill(box, ...chat.map((m) => h(`div.msg.${m.role}`, h('span.muted', `${time(m.ts)} `), h('b', m.from), ` ${m.text}`)));
    box.scrollTop = box.scrollHeight;
}

main();
