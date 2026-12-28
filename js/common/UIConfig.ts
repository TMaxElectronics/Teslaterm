import {ConnectionSetup, ConnectionTarget, Favourite, SimulatorChoice} from "./ConnectionConfig";
import {SimpleQCWPulseKey} from "./IPCConstantsToMain";
import {VolumeSetting} from "./MixerTypes";
import {AdvancedOptions} from "./Options";
import {StereoSettings} from "./Stereo";
import {UpdateMemory} from "./UpdateTypes";

export interface PrecountSettings {
    enabled: boolean;
    useMIDIQuarters: boolean;
    volumePercent: number;
    ontimePercent: number;
    delayMs: number;
    numBeats: number;
}
export interface ShowModeOptions {
    precount: PrecountSettings;
    skipInitialSilence: boolean;
    saveMixerToMIDI: boolean;
    // X-Touch: fader moves count without a touch (its touch sensing fails near running coils); no value display then
    ignoreFaderTouch?: boolean;
}


export interface SimpleQCWUIConfig {
    commonOptions: {[slider in SimpleQCWPulseKey]?: boolean};
}

export interface QCWUIConfig {
    simpleRamp: SimpleQCWUIConfig;
}

export type MainView = 'standard' | 'advanced';

// Colour-blind friendly palettes (styles/schemes/palettes.css); standard: the colour scheme's own colours
export type ColorPalette = 'standard' | 'red-green' | 'blue-yellow';

// off: the keys are left to other programs. all: Play/Pause, Stop, Next and Previous. stopOnly: Play/Pause and Stop,
// and they only pause and stop (devices like headsets can send Play by themselves)
export type MediaKeyMode = 'off' | 'all' | 'stopOnly';

export function mediaKeyMode(config: {mediaKeys?: boolean | MediaKeyMode} | undefined): MediaKeyMode {
    const value = config?.mediaKeys;
    return value === true || value === 'all' ? 'all' : value === 'stopOnly' ? 'stopOnly' : 'off';
}

export interface SyncedUIConfig {
    // Single coils saved by the user ("heart" button on the connect screen)
    favourites: Favourite[];
    // Saved lists of coils + extra services, for quickly starting e.g. a show
    setups: ConnectionSetup[];
    // The coil list as it was last connected, restored on the connect screen
    connectionList: ConnectionTarget[];
    // The simulator the user chose last, for a new simulated coil when the list has no other one. Missing: none yet
    lastSimulator?: SimulatorChoice;
    darkMode: boolean;
    colorPalette?: ColorPalette;
    // Main screen after connecting: simplified "standard" view or the full "advanced" one
    mainView: MainView;
    centralTelemetry: string[];
    midiPrograms: string[];
    // Indices of the VMS presets marked as drum map (GMDrums.isDrumProgram); undefined/empty: none marked
    midiDrumPrograms?: number[];
    // The keyboard's media keys (Play/Pause, Stop, Next, Previous) control the player (main/MediaKeys.ts). Off unless
    // switched on: while they are in use, other programs (music players, browsers) don't get them. true (from the
    // first version, a switch) means 'all'; read it with mediaKeyMode()
    mediaKeys?: boolean | MediaKeyMode;
    // "Untested on macOS" was read
    macUntestedSeen?: boolean;

    advancedOptions: AdvancedOptions;
    showmodeOptions: ShowModeOptions;
    qcwOptions: QCWUIConfig;
}

export interface CoilMixerState {
    channelSettings: Array<Partial<VolumeSetting>>;
    masterSetting: Partial<VolumeSetting>;
    sidSpecialSettings: Partial<VolumeSetting>;
}

/** In every entry of the maps by coil: which UD3 it belongs to (main/SavedCoilData.ts) */
export interface SavedForCoil {
    uid?: string;
    coilName?: string;
}

export interface SavedMixerState {
    coilSettings: { [coil: string]: CoilMixerState & SavedForCoil; };
    masterSettings: CoilMixerState;
    channelPrograms: string[];
    // Pan per MIDI channel set by the user (CC 10 value 0..127), overrides the file's own pan
    channelPans?: number[];
    // Glide time (MIDI CC 5 value 0..127) per MIDI channel at the start of the song, replaces the file's CC 5 there
    channelGlides?: number[];
    // Cue point in ms (songs that can jump, MIDI): loading and stopping the song go there
    cueMs?: number;
    // Stop point in ms (MIDI and SID): playback ends there as if the song were over
    stopMs?: number;
    // MIDI channels whose sustain pedal (CC 64) is ignored
    sustainOff?: number[];
    // Which is newer when a MIDI file with its own settings is loaded: the file or this (main/midi/midi_file.ts)
    sync?: SongSync;
}

export interface SongSync {
    // Hash of the settings in the MIDI file when it was last loaded or saved: another one now = changed elsewhere
    file?: string;
    // Coils (their keys in coilSettings) whose settings here already include the file's
    coils?: string[];
    // Time (ms) of the last change that isn't in the file
    changedAt?: number;
}

export interface FullUIConfig {
    syncedConfig: SyncedUIConfig;
    mixerStateBySong: { [filename: string]: SavedMixerState};
    // The VMS map last sent to the coils from this PC (file name and content). The PC preview plays with it, because
    // Teslaterm can't read the map back from a UD3.
    lastSentVMS?: {name: string, content: string};
    // Settings of each coil from its last connect, for simulating it while it is offline
    coilCache?: {[coil: string]: CachedCoil & SavedForCoil};
    // Hash of the VMS presets Teslaterm last sent to each coil, see main/vms/SessionVMS.ts. By UD3 name: for older
    // versions, and for coils without a unique ID
    vmsSentHash?: {[coilName: string]: string};
    // The same by UD3 ID
    vmsSentByID?: {[uid: string]: {coilName: string, hash: string}};
    // Teslaterm's own settings per coil
    coilSettings?: {[coil: string]: CoilSettings & SavedForCoil};
    // The coil (UD3 ID) that adopts what older versions saved under a name
    nameOwners?: {[coilName: string]: string};
    // The UD3 simulator program chosen last: new simulated coils start with it
    lastSimProgram?: string;
    // The UD3 firmware source folder Teslaterm builds its own simulator from, if the user chose one
    simSourceFolder?: string;
    // Update checks: on / off, the last result, skipped versions and UD3s (common/UpdateTypes.ts)
    updates?: UpdateMemory;
}

export interface CoilSettings {
    // Stereo placement (common/Stereo.ts). Not used by the UD3 firmware yet (see the firmware to-do list)
    stereo?: Partial<StereoSettings>;
}

export interface CachedCoil {
    // ISO time of the last connect
    savedAt: string;
    // Configuration parameters as [name, value]
    config: Array<[string, string]>;
}
