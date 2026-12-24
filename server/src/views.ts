// What the Producer dashboard and the Translator page are sent: plain snapshots built
// from the database plus live state.
import type { Config } from './config.ts';
import type { Db, RoomRow } from './db.ts';
import type { Live } from './live.ts';
import { defaultAudioSettings, paths } from './media.ts';

export function ingestUrls(cfg: Config, sourceKey: string) {
    const path = paths.source(sourceKey);
    return {
        srt: `srt://${cfg.publicHost}:${cfg.publicSrtPort}?streamid=publish:${path}`,
        rtmpServer: `rtmp://${cfg.publicHost}:${cfg.publicRtmpPort}/src`,
        rtmpKey: sourceKey,
    };
}

function roomView(db: Db, live: Live, room: RoomRow) {
    const mixer = live.mixerStatus.rooms[String(room.id)];
    const mixTranslators = mixer?.translators ?? {};
    const enabled = db.destinations(room.id).filter((d) => d.enabled === 1);
    const fwd = live.forwardStatus.get(room.id) ?? [];
    const muted = live.muted(room.id);
    return {
        id: room.id,
        language: room.language,
        token: room.token,
        settings: { ...defaultAudioSettings(), ...JSON.parse(room.settings) },
        onAir: live.onAir(room.id),
        translators: live.translatorsIn(room.id).map((s) => ({
            id: s.id,
            name: s.name,
            connected: s.sockets > 0,
            publishing: s.publishing,
            muted: muted.has(s.id),
            peakDb: mixTranslators[s.id]?.peak_db ?? null,
            gainDb: mixTranslators[s.id]?.gain_db ?? null,
        })),
        mixer: mixer
            ? {
                  state: mixer.state,
                  error: mixer.last_error ?? mixer.error,
                  restarts: mixer.restarts,
                  sourceGainDb: mixer.source_gain_db ?? null,
                  duckState: mixer.duck_state ?? null,
                  programmePeakDb: mixer.programme_peak_db ?? null,
              }
            : null,
        programmeLive: live.readyPaths.has(paths.programme(room.id)),
        destinations: db.destinations(room.id).map((d) => {
            const pos = enabled.findIndex((e) => e.id === d.id) + 1;
            const st = pos > 0 ? fwd.find((f) => f.pos === pos) : undefined;
            return {
                id: d.id,
                name: d.name,
                kind: d.kind,
                url: d.url,
                streamKey: d.stream_key,
                enabled: d.enabled === 1,
                status: st ? { state: st.state, lastError: st.lastError ?? '', bytes: st.outboundBytes ?? 0 } : null,
            };
        }),
    };
}

export function producerSnapshot(cfg: Config, db: Db, live: Live) {
    return {
        mediaError: live.mediaError,
        mixerError: live.mixerError,
        events: db.events().map((ev) => {
            const src = live.readyPaths.get(paths.source(ev.source_key));
            const preview = live.mixerStatus.previews[String(ev.id)];
            return {
                id: ev.id,
                name: ev.name,
                autoStart: ev.auto_start === 1,
                live: ev.live === 1,
                audioBitrate: ev.audio_bitrate,
                sourceKey: ev.source_key,
                ingest: ingestUrls(cfg, ev.source_key),
                sourceReady: !!src,
                sourceMode: sourceMode(src?.source?.type),
                sourceTracks: src?.tracks ?? [],
                sending: live.sending(ev),
                preview: preview ? { state: preview.state, error: preview.last_error ?? preview.error } : null,
                rooms: db.rooms(ev.id).map((room) => roomView(db, live, room)),
            };
        }),
    };
}

// The protocol the encoder is sending the Source with, from MediaMTX's name for the connection.
function sourceMode(type: string | undefined): 'srt' | 'rtmp' | null {
    if (type?.startsWith('srt')) return 'srt';
    return type?.startsWith('rtmp') ? 'rtmp' : null;
}

export function translatorSnapshot(db: Db, live: Live, room: RoomRow, sessionId: string) {
    const ev = db.event(room.event_id)!;
    const mixer = live.mixerStatus.rooms[String(room.id)];
    const muted = live.muted(room.id);
    return {
        you: sessionId,
        event: ev.name,
        language: room.language,
        sourceReady: live.sourceReady(ev),
        sending: live.sending(ev),
        onAir: live.onAir(room.id),
        translators: live.translatorsIn(room.id).map((s) => ({
            id: s.id,
            name: s.name,
            publishing: s.publishing,
            muted: muted.has(s.id),
            peakDb: mixer?.translators?.[s.id]?.peak_db ?? null,
            gainDb: mixer?.translators?.[s.id]?.gain_db ?? null,
        })),
    };
}
