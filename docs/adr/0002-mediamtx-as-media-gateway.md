# MediaMTX as the media gateway, not SRS

All media enters and leaves konryu through MediaMTX:
- Source ingest (SRT/RTMP)
- Translator voice (WHIP)
- Translator preview (WHEP)
- sending each Programme to its Destinations, through native forwarding

We chose it over SRS even though bunryu runs on SRS and the team knows it well. MediaMTX passes a Translator's WHIP audio to the mixer as Opus with no transcode, so the delay-sensitive voice path has the fewest steps. SRS would first transcode Opus to AAC (`rtc_to_rtmp`). SRS's main advantage, a built-in AAC-to-Opus transcode for the preview, is not needed, because the mixer encodes a 360p preview without B-frames for each Event anyway. That preview exists because browser WebRTC cannot play H.264 with B-frames, and broadcast encoders send them often.

## Destinations use MediaMTX's native forwarding

Each Room's Programme is published to its own MediaMTX path. Its Destinations are that path's `forward` list (MediaMTX v1.20 or later), so konryu runs no forwarder processes of its own. This was checked in the v1.21 source:
- **Live changes:** changing the list while live leaves unchanged Destinations running, and only added or removed ones start or stop (`internal/forward/manager.go`, `ReloadConf`).
- **Retries:** each Destination retries on its own after a fixed 5 s pause.
- **Status:** state, last error and bytes sent are available through the API.

We rejected one FFmpeg copy process per Destination, the bunryu pattern, because konryu would then have to supervise and back off each of those processes itself.
