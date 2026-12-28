import * as fs from "fs";
import {isSimulatorType, UD3ConnectionType} from "../common/constants";
import {
    ConnectionTarget,
    describeTarget,
    Favourite,
    fixSimOptions,
    fixTarget,
    fromUD3Options,
    makeDefaultTarget,
    makeId,
} from "../common/ConnectionConfig";
import {ChannelID} from "../common/IPCConstantsToRenderer";
import {VolumeChannel, VolumeKey, VolumeUpdate} from "../common/MixerTypes";
import {AdvancedOptions, PhysicalMixerType} from "../common/Options";
import {fixEngineChoice} from "../common/PreviewEngines";
import {
    SerialConnectionOptions,
    UD3ConnectionOptions,
    UDPConnectionOptions,
} from "../common/SingleConnectionOptions";
import {CachedCoil, CoilMixerState, CoilSettings, FullUIConfig, SavedMixerState, SyncedUIConfig} from "../common/UIConfig";
import {UpdateMemory} from "../common/UpdateTypes";
import {getOptionalUD3Connection} from "./connection/connection";
import {getDefaultSerialPortForConfig} from "./connection/types/SerialCommon";
import {choiceOfOlderVersion} from "./connection/simulator/SimStore";
import {settingsFile} from "./DataFolder";
import {ipcs} from "./ipc/IPCProvider";


let uiConfig: FullUIConfig | undefined;
// In the working directory when run from the source folder, in the user's data folder when installed
const FILENAME = settingsFile('tt-ui-config.json');

function makeDefaultAdvancedOptions(): AdvancedOptions {
    return {
        enableMIDIInput: false,
        midiOptions: {bonjourName: "Teslaterm", localName: "Teslaterm", port: 12001, runMidiServer: false},
        mixerOptions: {type: PhysicalMixerType.none, ip: 'localhost', port: 5004},
        netSidOptions: {enabled: false, port: 6581},
    };
}

/** Format used by older versions: a named single connection incl. its own advanced options */
interface LegacyConnectionPreset {
    name: string;
    options: UD3ConnectionOptions;
}

interface LegacyFullConnectionOptions {
    type?: UD3ConnectionType;
    serialOptions?: Partial<SerialConnectionOptions>;
    udpOptions?: Partial<UDPConnectionOptions>;
}

/** Converts the pre-favourites connection settings (presets, last connection) to the current format, in place. */
function migrateLegacyConnectionConfig(object: any) {
    const serialPort = getDefaultSerialPortForConfig();
    if (object.favourites === undefined && Array.isArray(object.connectionPresets)) {
        object.favourites = (object.connectionPresets as LegacyConnectionPreset[])
            .filter((preset) => preset?.options)
            .map((preset): Favourite => ({
                id: makeId(),
                name: preset.name,
                target: fixTarget(fromUD3Options(preset.options), serialPort),
            }));
    }
    if (object.connectionList === undefined && object.lastConnectOptions) {
        const last: LegacyFullConnectionOptions = object.lastConnectOptions;
        // Older versions defaulted to these placeholders
        const udpOptions = {...last.udpOptions};
        if (udpOptions.remoteDesc === 'None') {
            udpOptions.remoteDesc = '';
        }
        object.connectionList = [fixTarget({...last, udpOptions} as Partial<ConnectionTarget>, serialPort)];
    }
    delete object.connectionPresets;
    delete object.lastConnectOptions;
}

function fixAdvancedOptions(config: Partial<AdvancedOptions>): AdvancedOptions {
    const defaultConfig = makeDefaultAdvancedOptions();
    const fixed: AdvancedOptions = {...defaultConfig, ...config};
    fixed.mixerOptions = {...defaultConfig.mixerOptions, ...fixed.mixerOptions};
    fixed.midiOptions = {...defaultConfig.midiOptions, ...fixed.midiOptions};
    fixed.netSidOptions = {...defaultConfig.netSidOptions, ...fixed.netSidOptions};
    if (fixed.previewEngine) {
        fixed.previewEngine = fixEngineChoice(fixed.previewEngine);
    }
    return fixed;
}

/** Simulated coils saved before the simulator could be chosen: they keep the one they used (in place) */
function migrateSimulatedCoils(object: Partial<SyncedUIConfig>, lastSourceFolder: string | undefined) {
    const targets = [
        ...(object.favourites || []).map((fav) => fav.target),
        ...(object.setups || []).flatMap((setup) => setup.targets || []),
        ...(object.connectionList || []),
    ].filter((target) => target && isSimulatorType(target.type));
    for (const target of targets) {
        if (target.simOptions?.simSource === undefined && !fixSimOptions(target.simOptions).ownProgram) {
            target.simOptions = {...fixSimOptions(target.simOptions), ...choiceOfOlderVersion(lastSourceFolder)};
        }
    }
}

function fixSyncedConfig(object: Partial<SyncedUIConfig>, lastSourceFolder?: string) {
    migrateLegacyConnectionConfig(object);
    migrateSimulatedCoils(object, lastSourceFolder);
    object.advancedOptions = fixAdvancedOptions(object.advancedOptions);
    const serialPort = getDefaultSerialPortForConfig();
    object.favourites = (object.favourites || []).map((fav) => ({
        id: fav.id || makeId(),
        name: fav.name || describeTarget(fixTarget(fav.target, serialPort)),
        target: fixTarget(fav.target, serialPort),
    }));
    object.setups = (object.setups || []).map((setup) => ({
        advanced: fixAdvancedOptions(setup.advanced),
        id: setup.id || makeId(),
        name: setup.name || 'Setup',
        targets: (setup.targets || []).map((target) => fixTarget(target, serialPort)),
    }));
    object.connectionList = (object.connectionList || []).map((target) => fixTarget(target, serialPort));
    if (object.connectionList.length === 0) {
        object.connectionList = [makeDefaultTarget(serialPort)];
    }
    if (object.darkMode === undefined) {
        object.darkMode = false;
    }
    if (object.mainView !== 'standard' && object.mainView !== 'advanced') {
        object.mainView = 'standard';
    }
    if (object.centralTelemetry === undefined) {
        object.centralTelemetry = [];
    }
    if (object.midiPrograms === undefined) {
        // Matches VMS.example.mcf
        object.midiPrograms = [
            "default", "Synthkeyboard", "SynthTrump", "piano", "Trumpo", "Seashore", "Synth Drum", "reverse cymbal",
            "Bells", "wannabe Guitar", "Drum Map", "SortOf Organ", "80s Synth",
        ];
    }
    if (object.showmodeOptions === undefined) {
        object.showmodeOptions = {
            precount: {
                delayMs: 500,
                enabled: false,
                numBeats: 3,
                ontimePercent: 50,
                useMIDIQuarters: true,
                volumePercent: 20,
            },
            saveMixerToMIDI: false,
            skipInitialSilence: false,
        };
    }
    if (object.qcwOptions === undefined) {
        object.qcwOptions = {
            simpleRamp: {
                commonOptions: {
                    initialTime: true,
                    pulseWidth: true,
                    slope: true,
                },
            },
        };
    }
    return object as SyncedUIConfig;
}

function getFileData() {
    let object: Partial<FullUIConfig> = (() => {
        try {
            const json = fs.readFileSync(FILENAME, {encoding: 'utf-8'});
            return JSON.parse(json);
        } catch (x) {
            console.warn("Failed to read UI config:", x);
            return {};
        }
    })();
    if (object.syncedConfig === undefined) {
        object = {syncedConfig: fixSyncedConfig(object as Partial<SyncedUIConfig>)};
    } else {
        object.syncedConfig = fixSyncedConfig(object.syncedConfig, object.simSourceFolder);
    }
    if (object.mixerStateBySong === undefined) {
        object.mixerStateBySong = {};
    }
    return object as FullUIConfig;
}

let configDirty: boolean = false;
// What the file holds: loading a song marks the settings as changed even if they are the same, and rewriting an
// unchanged file every song keeps file sync tools (cloud folders) busy
let lastWritten: string | undefined;

/** wait: written when this returns (the process may be ended right after) */
export function saveUIConfigNow(wait: boolean = false) {
    if (configDirty) {
        const content = JSON.stringify(getUIConfig(), undefined, 2);
        if (content !== lastWritten) {
            lastWritten = content;
            if (wait) {
                try {
                    fs.writeFileSync(FILENAME, content);
                } catch (e) {
                    console.warn('Saving the UI config', e);
                }
            } else {
                fs.writeFile(FILENAME, content, () => {});
            }
        }
        configDirty = false;
        // The song's settings only go into the MIDI file after asking (midi/MidiSettingsPrompt.ts)
    }
}

export function getUIConfig() {
    if (!uiConfig) {
        uiConfig = getFileData();
        setInterval(saveUIConfigNow, 5000);
    }
    return uiConfig;
}

export function getCoilSettings(name: string): CoilSettings {
    return getUIConfig().coilSettings?.[name] || {};
}

export function setCoilSettings(name: string, patch: Partial<CoilSettings>) {
    const config = getUIConfig();
    config.coilSettings = {...(config.coilSettings || {}), [name]: {...getCoilSettings(name), ...patch}};
    configDirty = true;
}

export function getCoilCache(name: string): CachedCoil | undefined {
    return getUIConfig().coilCache?.[name];
}

export function setCoilCache(name: string, entry: CachedCoil) {
    const config = getUIConfig();
    config.coilCache = {...(config.coilCache || {}), [name]: entry};
    configDirty = true;
}

export function getLastSimProgram(): string {
    return getUIConfig().lastSimProgram || '';
}

export function setLastSimProgram(program: string) {
    const config = getUIConfig();
    if (program && config.lastSimProgram !== program) {
        config.lastSimProgram = program;
        configDirty = true;
    }
}

export function getSimSourceFolder(): string {
    return getUIConfig().simSourceFolder || '';
}

export function setSimSourceFolder(folder: string) {
    const config = getUIConfig();
    if (config.simSourceFolder !== folder) {
        config.simSourceFolder = folder;
        configDirty = true;
    }
}

/** What the update checks remember (main/updates/UpdateCheck.ts) */
export function getUpdateMemory(): UpdateMemory {
    return getUIConfig().updates || {};
}

export function setUpdateMemory(patch: Partial<UpdateMemory>) {
    const config = getUIConfig();
    config.updates = {...(config.updates || {}), ...patch};
    configDirty = true;
}

export function getVMSSentHash(coilName: string): string | undefined {
    return getUIConfig().vmsSentHash?.[coilName];
}

export function setVMSSentHash(coilName: string, hash: string) {
    const config = getUIConfig();
    config.vmsSentHash = {...(config.vmsSentHash || {}), [coilName]: hash};
    configDirty = true;
}

/**
 * A coil was renamed (ud_name) while connected: what Teslaterm keeps by its name moves to the new name (its own
 * settings, the cache for simulating it, the VMS presets it holds, its mixer settings in every song). Data that
 * already exists under the new name (another coil that has it) stays. `keepOld`: another coil has the old name, so the
 * data is copied instead.
 */
export function renameCoilData(oldName: string, newName: string, keepOld: boolean) {
    const config = getUIConfig();
    const move = <T>(byName: {[name: string]: T} | undefined) => {
        if (byName && oldName in byName && !(newName in byName)) {
            byName[newName] = structuredClone(byName[oldName]);
            if (!keepOld) {
                delete byName[oldName];
            }
        }
    };
    move(config.coilSettings);
    move(config.coilCache);
    move(config.vmsSentHash);
    for (const song of Object.values(config.mixerStateBySong || {})) {
        move(song.coilSettings);
        if (song.sync?.coils) {
            song.sync.coils = [...new Set(song.sync.coils.flatMap((name) =>
                name !== oldName ? [name] : keepOld ? [oldName, newName] : [newName]))];
        }
    }
    configDirty = true;
}

export function setUIConfig(newConfig: Partial<SyncedUIConfig>) {
    uiConfig.syncedConfig = {...uiConfig.syncedConfig, ...newConfig};
    configDirty = true;
    ipcs.misc.syncUIConfig();
}

export function getDefaultVolumes(mediaFile: string): SavedMixerState {
    const emptyVolumes: SavedMixerState = {
        channelPrograms: [],
        coilSettings: {},
        masterSettings: {
            channelSettings: [],
            masterSetting: {},
            sidSpecialSettings: {},
        },
    };
    return getUIConfig().mixerStateBySong[mediaFile] || emptyVolumes;
}

function updateVolume(
    channel: VolumeChannel | undefined, oldSettings: Partial<CoilMixerState> | undefined, update: VolumeUpdate,
): CoilMixerState {
    if (!oldSettings) {
        oldSettings = {};
    }
    if (channel === undefined) {
        return {
            channelSettings: oldSettings.channelSettings || [],
            masterSetting: {...oldSettings.masterSetting, ...update},
            sidSpecialSettings: oldSettings.sidSpecialSettings,
        };
    } else if (channel === 'sidSpecial') {
        return {
            channelSettings: oldSettings.channelSettings || [],
            masterSetting: {...oldSettings.masterSetting},
            sidSpecialSettings: {...oldSettings.sidSpecialSettings, ...update},
        };
    } else {
        const newChannels = [...(oldSettings.channelSettings || [])];
        const oldSetting = newChannels[channel] || {};
        newChannels[channel] = {...oldSetting, ...update};
        return {
            channelSettings: newChannels,
            masterSetting: oldSettings.masterSetting || {},
            sidSpecialSettings: oldSettings.sidSpecialSettings,
        };
    }
}

// Counts changes of song settings made through the mixer, cue / stop points, pan and programs (midi_file.ts: no
// change counted = nothing to save, whatever else settled after loading)
let songSettingsEdits = 0;

export function getSongSettingsEdits() {
    return songSettingsEdits;
}

/** Stores a song's settings after a change by the user; a real change is newer than what the MIDI file holds */
function storeChangedSettings(mediaFile: string, data: SavedMixerState) {
    const content = (state: SavedMixerState) => JSON.stringify({...state, sync: undefined});
    if (content(data) !== content(getDefaultVolumes(mediaFile))) {
        data.sync = {...data.sync, changedAt: Date.now()};
    }
    overwriteStoredMixerState(mediaFile, data);
}

/**
 * A song's settings were written into a MIDI file (key `savedAs`: another one than `mediaFile` after "Save as", which
 * then gets a copy of the settings). Changes made after `capturedAt` are not in the file.
 */
export function markSongSaved(mediaFile: string, savedAs: string, file: string, coils: string[], capturedAt: number) {
    const settings = structuredClone(getDefaultVolumes(mediaFile));
    const changedAt = settings.sync?.changedAt;
    settings.sync = {coils: [...new Set([...(settings.sync?.coils || []), ...coils])], file};
    if (changedAt > capturedAt) {
        settings.sync.changedAt = changedAt;
    }
    overwriteStoredMixerState(savedAs, settings);
}

export function updateDefaultVolumes(mediaFile: string, key: VolumeKey, update: VolumeUpdate) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    if (key.coil === undefined) {
        newDefaults.masterSettings = updateVolume(key.channel, newDefaults.masterSettings, update);
    } else {
        const coilName = getOptionalUD3Connection(key.coil)?.getUDName();
        if (coilName) {
            newDefaults.coilSettings = {
                ...newDefaults.coilSettings,
                [coilName]: updateVolume(key.channel, newDefaults.coilSettings[coilName], update),
            };
            // From now on the file's settings for this coil are older
            const coils = new Set(newDefaults.sync?.coils || []);
            newDefaults.sync = {...newDefaults.sync, coils: [...coils.add(coilName)]};
        }
    }
    storeChangedSettings(mediaFile, newDefaults);
}

export function overwriteStoredMixerState(mediaFile: string, data: SavedMixerState) {
    uiConfig.mixerStateBySong[mediaFile] = data;
    configDirty = true;
}

export function updateDefaultPan(mediaFile: string, channel: ChannelID, pan: number) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    newDefaults.channelPans = [...(newDefaults.channelPans || [])];
    newDefaults.channelPans[channel] = pan;
    storeChangedSettings(mediaFile, newDefaults);
}

/** A channel's glide time at the start of the song (CC 5 value), set in the track's menu or on the X-Touch */
export function updateDefaultGlide(mediaFile: string, channel: ChannelID, glide: number) {
    if (!mediaFile || typeof channel !== 'number') {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    newDefaults.channelGlides = [...(newDefaults.channelGlides || [])];
    newDefaults.channelGlides[channel] = glide;
    storeChangedSettings(mediaFile, newDefaults);
}

/** A channel's glide time is removed from the song settings: the file's plays again */
export function clearDefaultGlide(mediaFile: string, channel: ChannelID) {
    const glides = mediaFile ? getDefaultVolumes(mediaFile).channelGlides : undefined;
    if (!glides || typeof glides[channel as number] !== 'number') {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    const left = [...glides];
    delete left[channel as number];
    newDefaults.channelGlides = left.some((glide) => typeof glide === 'number') ? left : undefined;
    storeChangedSettings(mediaFile, newDefaults);
}

/** A channel's fixed pan (set with the knob) is removed from the song settings: the file's pans play again */
export function clearDefaultPan(mediaFile: string, channel: ChannelID) {
    const pans = mediaFile ? getDefaultVolumes(mediaFile).channelPans : undefined;
    if (!pans || typeof pans[channel as number] !== 'number') {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    newDefaults.channelPans = [...pans];
    delete newDefaults.channelPans[channel as number];
    storeChangedSettings(mediaFile, newDefaults);
}

/** Sustain pedal (CC 64) of a MIDI channel ignored or not */
export function setSongSustainOff(mediaFile: string, channel: number, off: boolean) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    const channels = new Set(newDefaults.sustainOff || []);
    if (off) {
        channels.add(channel);
    } else {
        channels.delete(channel);
    }
    newDefaults.sustainOff = [...channels].sort((a, b) => a - b);
    if (newDefaults.sustainOff.length === 0) {
        delete newDefaults.sustainOff;
    }
    storeChangedSettings(mediaFile, newDefaults);
}

/** Stop point of a song (undefined: none) */
export function setSongStop(mediaFile: string, stopMs: number | undefined) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    if (stopMs === undefined) {
        delete newDefaults.stopMs;
    } else {
        newDefaults.stopMs = Math.max(0, Math.round(stopMs));
    }
    storeChangedSettings(mediaFile, newDefaults);
}

/** Cue point of a song (undefined: none) */
export function setSongCue(mediaFile: string, cueMs: number | undefined) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    if (cueMs === undefined) {
        delete newDefaults.cueMs;
    } else {
        newDefaults.cueMs = Math.max(0, Math.round(cueMs));
    }
    storeChangedSettings(mediaFile, newDefaults);
}

/** No sound preset for a channel any more (Live mode: the input's own program changes apply) */
export function clearDefaultProgram(mediaFile: string, channel: ChannelID) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
    newDefaults.channelPrograms = [...newDefaults.channelPrograms];
    delete newDefaults.channelPrograms[channel];
    storeChangedSettings(mediaFile, newDefaults);
}

export function updateDefaultProgram(mediaFile: string, channel: ChannelID, programID: number) {
    if (!mediaFile) {
        return;
    }
    ++songSettingsEdits;
    const programName = getUIConfig().syncedConfig.midiPrograms[programID];
    if (programName !== undefined) {
        const newDefaults: SavedMixerState = {...getDefaultVolumes(mediaFile)};
        newDefaults.channelPrograms = [...newDefaults.channelPrograms];
        newDefaults.channelPrograms[channel] = programName;
        storeChangedSettings(mediaFile, newDefaults);
    }
}
