# Teslaterm

Teslaterm is the control program for Tesla coils driven by a [UD3](https://github.com/Netzpfuscher/UD3). It connects to one or more coils, plays music on them, runs them in TR mode, shows their telemetry and changes their settings and firmware. It runs on Windows, Linux and macOS.

## What you need

- A coil with a UD3, connected by USB / serial or over the network (for example through a [Fibernet](https://github.com/TMaxElectronics/UD3-Fibernet-Firmware)).
- Teslaterm 5.0.0 is made for UD3 firmware 4.0.0 and Fibernet firmware 1.0.0. It also connects to older UD3 firmware, so that you can update it from Teslaterm, but some features are then missing.
- Teslaterm 4.0.1 and older cannot connect to UD3 firmware 4.0.0 over USB / serial or the network. Install Teslaterm 5.0.0 before you update the UD3.

## Download

Get the latest version from the [Releases page](https://github.com/TMaxElectronics/Teslaterm/releases):

- Windows: `teslaterm-setup-windows.exe` (installs for the current user, no administrator rights needed), or `teslaterm-windows.zip`
- Linux: `teslaterm-linux-x86_64.AppImage` (make it executable and start it), `teslaterm-linux-amd64.deb`, or `teslaterm-linux.tar.gz` (unpack it and start `teslaterm` in the folder)
- macOS: `teslaterm-mac-arm64.dmg` (Apple silicon) or `teslaterm-mac-x64.dmg` (Intel)

The builds are not signed. On Windows, SmartScreen warns at the first start: choose "More info", then "Run anyway". On macOS, allow the first start under System Settings > Privacy & Security > "Open Anyway". The Linux and macOS builds are less tested than the Windows one.

On Linux:

- The AppImage needs libfuse2 (on Ubuntu 24.04: `sudo apt install libfuse2t64`). Without it, start it with `--appimage-extract-and-run`.
- If the unpacked `teslaterm-linux.tar.gz` stops with a message about `chrome-sandbox`, run this in its folder: `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`
- For a UD3 on USB / serial your user must be in the group `dialout` (Debian, Ubuntu) or `uucp` (Arch), for example `sudo usermod -aG dialout $USER`. Then log out and in again.

Teslaterm tells you when a newer version of Teslaterm, the UD3 firmware or the Fibernet firmware is out (this daily check of github.com can be switched off). The Windows installer version and the AppImage can update themselves with one click; for the other builds Teslaterm opens the release page.

## Trying it without a coil

Choose the connection type **Simulated Coil** on the connect screen. It runs the real UD3 firmware as a program on your computer, with telemetry, settings and alarms like a real coil, so you can try Teslaterm and your songs without hardware. Teslaterm downloads the simulator of the chosen UD3 release for your computer, or builds it from the firmware source if the release has none for it. On Windows it needs WSL (Windows Subsystem for Linux) with a Linux system installed. On Linux and macOS (x86_64 and ARM) the simulator runs directly. The UD3 4.0.0 release has simulators for x86_64 Linux (the one Windows uses in WSL, and the only one that has been run so far) and ARM Linux (not tested). It has none for macOS: on a Mac, Teslaterm offers "Build from source", which is untested and may fail.

## What it does

- Plays MIDI and SID files on several coils at once, with a playlist, cue and stop points, loops and a countdown. Live mode plays from a MIDI keyboard or network MIDI.
- Track view: every MIDI track as a lane with its notes, preset, volume, pan and coil routing, with tools to edit the file. Song settings can be saved in the MIDI file.
- Graphical editor for VMS presets (the UD3's sound programs), with example presets and presets read back from the UD3.
- PC preview: hear a coil or a track on the computer, made with the UD3's own synth code.
- TR mode for one or more coils, with a master ontime that each coil's own maximum limits.
- Scope and telemetry: all telemetry values recorded with units (about one hour in full resolution), any number of traces, cursors and measurements. The black box (formerly flight recorder) saves recordings to a file that can be opened again later.
- Settings with plain names and explanations, a setup assistant for new coils, and a Tune tab with a frequency sweep (needs UD3 4.0.0).
- Firmware updates for the UD3 (over USB / serial or through the Fibernet) and for the Fibernet itself, with a settings backup before flashing.
- Behringer X-Touch support over the network: faders, encoders, meters, transport buttons and names on the displays.
- Show mode, which locks settings, files and editing during a performance while volume, transport and TR stay usable.

Coils are disarmed when Teslaterm connects, and Esc is always the emergency stop.

## Building from source

You need [Node.js](https://nodejs.org/) 22.12 or newer and git.

```
git clone https://github.com/TMaxElectronics/Teslaterm.git
cd Teslaterm
npm install
npm start
```

`npm start` compiles the TypeScript and starts Teslaterm. To build the installers, run `npm run dist-windows`, `npm run dist-linux` (AppImage), `npm run dist-linux-deb` or `npm run dist-mac` on that system; the results are in `dist/`.

The PC preview engine (`assets/ud3synth/ud3synth.wasm`) is included. It is only rebuilt when a clone of the UD3 firmware is next to the Teslaterm folder (`../UD3`).

## Firmware

- UD3 firmware: [Netzpfuscher/UD3](https://github.com/Netzpfuscher/UD3)
- Fibernet firmware: [TMaxElectronics/UD3-Fibernet-Firmware](https://github.com/TMaxElectronics/UD3-Fibernet-Firmware)

## Credits

Teslaterm was started by Netzpfuscher, the author of the UD3, and maintained for years by malte0811, who wrote large parts of it. This version builds on their work.

## Licence

MIT, see [LICENSE](LICENSE).
