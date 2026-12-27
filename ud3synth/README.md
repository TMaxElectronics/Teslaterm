# ud3synth: UD3 sound preview on the PC

Plays MIDI and SID through the UD3 firmware's own synth code and turns the pulses the coil would fire into audio. The
coils are not involved.

**The source of the engine is in the UD3 firmware repository, folder `preview/`** (how it works, its interface, its
build script). `src/`, `sources.sh`, `build-native.sh` and `test/test_render.c` here are an unused copy of it, kept
until that folder is committed there: change the UD3 repository's files, not these.

## Which engine plays

- **Built-in**: `assets/ud3synth/ud3synth.wasm`, committed in this repository. The VMS editor uses it, and so
  does every coil without an engine of its own (test and custom firmware, releases without an engine, no internet).
  Where the coil's firmware is older, Teslaterm changes what it sends to the twin so it sounds like the coil
  (`js/main/vms/VMSCoilSupport.ts`, `js/main/preview/PreviewRouter.ts`).
- **The coil's own**: a coil that runs exactly a UD3 release gets the engine attached to that release
  (`ud3synth.wasm`, `ud3synth.json`). `js/main/preview/EngineStore.ts` downloads it once after the coil connected,
  checks it and keeps it in `<user data>/preview-engines/`. Its twin gets exactly what the coil gets.
- **One for everything**: the option "Preview engine" (connect screen, Advanced options; while connected: ⋯ menu,
  Playback options) sets the built-in engine, a downloaded release's, or a `ud3synth.wasm` file (for example built from
  a custom firmware with `preview/build.js`) for all coils and the VMS editor. It plays as it is: nothing is adapted to
  the coils' firmware. A file that can't be used is replaced by the built-in engine, with a note
  (`js/main/preview/FixedEngine.ts`).

Teslaterm only loads engines whose interface number (ABI) it knows: `js/common/PreviewEngines.ts` and
`assets/ud3synth/ud3synth-worklet.js`.

## Coil twins (main screen: Preview and Listen)

Every connected coil can get a simulated twin: its own instance of the engine, fed what Teslaterm sends to that coil
(`js/main/preview/PreviewRouter.ts` decides, `js/render/preview/TwinHost.ts` runs the engines):

- the MIDI bytes (incl. the per-coil channel volumes), SID frames and the MIN_ID_SYNTH switches,
- every `set`, `kill`, `tr` and `oneshot` command, run by the firmware's own command functions,
- the coil's configuration (`config_get`, applied with `set`) and the VMS map last sent from this PC (stored in the UI
  config, because a map can't be read back from a UD3).

**Preview** (headphones on a fader strip): the twin plays everything; the real coil gets no notes, no `tr start` and
no oneshots (parameters and the kill bit still go to it). **Listen** (headphones on a track): while any track is
listened to, the twins play only the listened tracks, each on the twins of the coils it is routed to, ignoring mute
and solo; the real coils are not affected.

Like on a real UD3, `kill set` sets the ontime (`pw`) to 0; Teslaterm sends the ontime again after a kill reset.

## Building the built-in engine

```sh
npm run build-preview                       # build now
node ud3synth/build.js --if-needed          # only if missing or older than a source
node ud3synth/build.js --ud3 ../path/to/UD3 # UD3 repository somewhere else
```

`build.js` runs `preview/build.js` of the UD3 clone next to the Teslaterm folder (`../UD3`, else `./UD3`). `npm start`
and the VS Code launches call it with `--if-needed`, which never stops the start; without a clone the committed file is
used as it is. The compiler (Zig 0.13.0) is downloaded once into `ud3synth/.zig/` (git-ignored) and checked against its
SHA-256. When a build changes `ud3synth.wasm`, commit it.

Test frames for the native test program (`preview/build-native.sh` in the UD3 repository):
`node ud3synth/test/make_packets.js 1 adr.vms` writes template 1 as upload frames.
