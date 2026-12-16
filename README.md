# Launchkey Bridge (LUNA Add On)

| Control | Does |
|---|---|
| Faders 1-8 / 9 | Track volume / master (pick up at the current level) |
| Buttons under faders 1-8 | Record-arm, or select |
| Button under fader 9 | Switches those buttons between arm and select |
| Track left / right | Selects previous / next track; faders follow in banks of eight |
| Pads (DAW pad mode) | Top row mute, bottom row solo |
| Encoders, Mixer mode | Pan |
| Encoders, Sends mode | Send level; encoder arrows choose send 1-8 |
| Encoders, Plugin mode | Plugin on the selected track; encoder arrows page the parameters |
| Pad up / down arrows | Previous / next plugin on the selected track |
| Button right of the top pads | Bypass that plugin |
| Capture MIDI | Add a marker at the playhead |
| Shift + Track left / right | Previous / next marker |
| Play, Stop, Record, Loop | Transport |
| Metronome | Click during play and record |
| Undo / Shift+Undo | Undo / redo |

The screen shows the fader bank and selected track, plus the last thing you changed. Pads
are dim for a track, bright when muted or soloed. Fader buttons light red when armed, white
when selected.

Not mapped: Quantise and the Function button. Fader banks follow the track selected in LUNA. Needs LUNA 3.1.2 or later.

## Build and install

`npx ua-builder pack` from the [LUNA Builder SDK](https://github.com/uaudio-labs/luna-builder-sdk)
makes a `.lunaaddon` file; open it to install.

`vendor/luna.global.js` is Universal Audio's LUNA Builder SDK, licensed Apache-2.0.
