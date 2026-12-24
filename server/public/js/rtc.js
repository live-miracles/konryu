// WHIP (publish) and WHEP (play) clients, through konryu's signalling proxy.
// Candidates are gathered before the offer is sent, so no trickle ICE is needed.

const GATHER_TIMEOUT_MS = 2500;

/** @returns {Promise<void>} */
function gathered(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            pc.removeEventListener('icegatheringstatechange', check);
            resolve();
        };
        const check = () => pc.iceGatheringState === 'complete' && done();
        pc.addEventListener('icegatheringstatechange', check);
        setTimeout(done, GATHER_TIMEOUT_MS);
    });
}

async function negotiate(pc, url) {
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
        credentials: 'same-origin',
    });
    if (res.status !== 201) {
        const text = await res.text().catch(() => '');
        throw new Error(`media server refused (${res.status}) ${text.slice(0, 200)}`);
    }
    const location = res.headers.get('Location');
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    return location;
}

// A WebRTC session that reconnects by itself when the connection fails.
class Session {
    constructor(url, onState) {
        this.url = url;
        this.onState = onState ?? (() => {});
        this.pc = null;
        this.location = null;
        this.closed = false;
        this.retryTimer = null;
        this.failTimer = null;
    }

    // Each kind of session adds its own tracks to a new connection.
    /** @param {RTCPeerConnection} _pc */
    setup(_pc) {
        throw new Error('setup() is not implemented');
    }

    async start() {
        this.closed = false;
        await this.connect();
    }

    async connect() {
        this.teardown();
        if (this.closed) return;
        this.onState('connecting');
        const pc = new RTCPeerConnection();
        this.pc = pc;
        this.setup(pc);
        pc.addEventListener('connectionstatechange', () => {
            if (pc !== this.pc) return;
            const s = pc.connectionState;
            this.onState(s);
            clearTimeout(this.failTimer);
            if (s === 'failed') this.retry(1000);
            else if (s === 'disconnected') this.failTimer = setTimeout(() => this.retry(0), 4000);
        });
        try {
            this.location = await negotiate(pc, this.url);
        } catch (e) {
            this.onState('error', e.message);
            this.retry(3000);
        }
    }

    retry(ms) {
        if (this.closed) return;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), ms);
    }

    teardown() {
        clearTimeout(this.failTimer);
        if (this.pc) {
            this.pc.close();
            this.pc = null;
        }
        if (this.location) {
            fetch(this.location, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
            this.location = null;
        }
    }

    stop() {
        this.closed = true;
        clearTimeout(this.retryTimer);
        this.teardown();
        this.onState('stopped');
    }
}

export class WhipPublisher extends Session {
    constructor(url, stream, onState) {
        super(url, onState);
        this.stream = stream;
    }

    setup(pc) {
        for (const track of this.stream.getAudioTracks()) {
            pc.addTransceiver(track, { direction: 'sendonly', streams: [this.stream] });
        }
    }

    replaceStream(stream) {
        this.stream = stream;
        const sender = this.pc?.getSenders().find((s) => s.track?.kind === 'audio');
        if (sender) sender.replaceTrack(stream.getAudioTracks()[0]);
    }
}

export class WhepPlayer extends Session {
    constructor(url, mediaEl, onState) {
        super(url, onState);
        this.mediaEl = mediaEl;
    }

    setup(pc) {
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
        const stream = new MediaStream();
        pc.addEventListener('track', (e) => {
            stream.addTrack(e.track);
            this.mediaEl.srcObject = stream;
            this.mediaEl.play().catch(() => {});
        });
    }
}

// The browser's own voice processing stays off: konryu runs auto-gain, then noise
// suppression, on the server. Browser noise suppression also cuts quiet voices.
export function micConstraints(deviceId) {
    return {
        audio: {
            deviceId: deviceId ? { exact: deviceId } : undefined,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
        },
        video: false,
    };
}

// Peak level of a stream in dBFS, read every animation frame.
export function peakMeter(stream, onPeak) {
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let raf = 0;
    const tick = () => {
        an.getFloatTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        onPeak(peak > 0 ? 20 * Math.log10(peak) : -120);
        raf = requestAnimationFrame(tick);
    };
    tick();
    return () => {
        cancelAnimationFrame(raf);
        ctx.close();
    };
}
