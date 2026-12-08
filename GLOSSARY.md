# Konryu

Konryu mixes live human translation into a programme feed: translators listen to the source, speak their language, and konryu sends the source mixed with their voice to broadcast destinations.

## Language

### Structure

**Event**:
One live programme, with exactly one Source and one or more Rooms.
_Avoid_: Session, show, stream

**Source**:
The incoming SRT or RTMP feed of an Event, carrying the original video and audio.
_Avoid_: Input, original, English feed

**Room**:
One target language within an Event, where that language's Translators work and from which its Programme is sent.
_Avoid_: Channel, language stream

**Programme**:
A Room's output: the Source video with the Source audio mixed with the on-air Translator's voice.
_Avoid_: Output, mix, final mix

**Destination**:
An SRT or RTMP(S) address that a Programme is sent to; a Room has one or more.
_Avoid_: Output, target, endpoint

**Go live**:
The Producer's action that lets an Event send its Programmes; once live, the Event sends whenever its Source is present until the Producer ends it.
_Avoid_: Start, arm, publish

**Auto-start**:
An Event option under which the Event goes live by itself as soon as its Source arrives, with no Producer action.
_Avoid_: Auto-live, autoplay

**Encoding settings**:
An Event's settings for how Programme audio is encoded, shared by all its Rooms.
_Avoid_: Profile, output settings

### People

**Producer**:
The person who sets up Events, Rooms and Destinations and supervises them live.
_Avoid_: Admin, operator

**Translator**:
A person who listens to the Source and speaks its translation into a Room.
_Avoid_: Interpreter

**On-air**:
The state of the one Translator in a Room whose voice is in the Programme; any other connected Translators are on standby.
_Avoid_: Live, active

**Handover**:
Moving on-air from one Translator to another in the same Room.
_Avoid_: Switch, swap

**Preview**:
The low-resolution copy of the Source that Translators watch and listen to.
_Avoid_: Return feed, monitor

### Audio

**Auto-gain**:
Automatic adjustment of a Translator's input gain so their voice peaks land in a fixed target range, applied only while they speak.
_Avoid_: AGC, normalisation

**Noise suppression**:
Removal of background noise from a Translator's voice, applied after auto-gain so quiet voices are raised before they are judged as noise.
_Avoid_: Denoise, noise gate

**Ducking**:
Lowering the Source audio in a Programme while the on-air Translator speaks, and restoring it after they fall silent.
_Avoid_: Sidechain, auto-mute

**Audio settings**:
A Room's current ducking, auto-gain and delay values; they start from defaults and the Producer can change them while live.
_Avoid_: Config, presets
