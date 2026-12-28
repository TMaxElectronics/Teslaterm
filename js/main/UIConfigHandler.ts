import * as fs from "fs";
import {CoilID, isSimulatorType, UD3ConnectionType} from "../common/constants";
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
import {ChannelID, ToastSeverity} from "../common/IPCConstantsToRenderer";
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
import {copySessionSong, getCoilIdentity, getSessionCoil} from "./connection/SessionCoils";
import {getDefaultSerialPortForConfig} from "./connection/types/SerialCommon";
import {choiceOfOlderVersion} from "./connection/simulator/SimStore";
import {settingsFile} from "./DataFolder";
import {logError} from "./ErrorLog";
import {ipcs} from "./ipc/IPCProvider";
import {
    adoptSaved, ByCoil, CoilIdentity, moveToName, readSaved, savedKey, writeSaved,
} from "./SavedCoilData";
import {backupSettingsFile, removeWrongTypes} from "./SettingsRepair";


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
    object.showmodeOptions = {
        saveMixerToMIDI: false,
        skipInitialSilence: false,
        ...object.showmodeOptions,
        precount: {
            delayMs: 500,
            enabled: false,
            numBeats: 3,
            ontimePercent: 50,
            useMIDIQuarters: true,
            volumePercent: 20,
            ...object.showmodeOptions?.precount,
        },
    };
    if (object.qcwOptions?.simpleRamp?.commonOptions === undefined) {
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

// The settings file was damaged. toBackUp: it still has to be copied before it may be written
let damage: {copy?: string, toBackUp: boolean, announced: boolean} | undefined;

/** Keeps a copy of the damaged file; false if there is none yet */
function backUpDamagedFile(): boolean {
    if (damage?.toBackUp) {
        try {
            damage.copy = backupSettingsFile(FILENAME);
            damage.toBackUp = false;
        } catch (e) {
            // Gone meanwhile: nothing to keep
            damage.toBackUp = e?.code !== 'ENOENT';
            console.warn('Copying the damaged settings file', e);
        }
    }
    return !damage?.toBackUp;
}

function settingsDamaged(what: string) {
    damage = {announced: false, toBackUp: true};
    backUpDamagedFile();
    logError('settings file', `${FILENAME} is damaged, defaults are used for: ${what}. ` +
        (damage.copy ? `The file as it was: ${damage.copy}` : 'There is no copy of it.'));
}

/** The main screen is there: a damaged settings file is told about once */
export function announceSettingsDamage() {
    if (damage && !damage.announced) {
        damage.announced = true;
        // Now the repaired settings may be written (not told about again at the next start)
        configDirty = true;
        ipcs.misc.openGenericToast(
            'Settings file',
            'The settings file was damaged, so some settings are back at their defaults' +
            (damage.copy ? `; the old file is kept as ${damage.copy}.` : '.'),
            ToastSeverity.warning,
            'settings-damaged',
        );
    }
}

/** The settings in the file (empty without a file), without what is damaged */
function readSettingsFile(): Partial<FullUIConfig> {
    try {
        // (some editors put a mark at the start, which JSON doesn't know)
        const {content, problems} = removeWrongTypes(JSON.parse(fs.readFileSync(FILENAME, 'utf-8').replace(/^\uFEFF/, '')));
        if (problems.length > 0) {
            settingsDamaged(problems.slice(0, 10).join(', ') + (problems.length > 10 ? ', …' : ''));
        }
        return content;
    } catch (e) {
        if (e?.code !== 'ENOENT') {
            settingsDamaged(`everything (${e})`);
        }
        return {};
    }
}

function getFileData(): FullUIConfig {
    try {
        return completeSettings(readSettingsFile());
    } catch (e) {
        // Damaged in a way removeWrongTypes doesn't know: never fail here, everything needs the settings
        settingsDamaged(`everything (${e})`);
        return completeSettings({});
    }
}

function completeSettings(object: Partial<FullUIConfig>): FullUIConfig {
    if (object.syncedConfig === undefined) {
        object = {syncedConfig: fixSyncedConfig(object as Partial<SyncedUIConfig>)};
    } else {
        object.syncedConfig = fixSyncedConfig(object.syncedConfig, object.simSourceFolder);
    }
    if (object.mixerStateBySong === undefined) {
        object.mixerStateBySong = {};
    }
    for (const song of Object.values(object.mixerStateBySong)) {
        song.channelPrograms ??= [];
        song.coilSettings ??= {};
        song.masterSettings = {channelSettings: [], masterSetting: {}, sidSpecialSettings: {}, ...song.masterSettings};
    }
    return object as FullUIConfig;
}

let configDirty: boolean = false;
// What the file holds: loading a song marks the settings as changed even if they are the same, and rewriting an
// unchanged file every song keeps file sync tools (cloud folders) busy
let lastWritten: string | undefined;

/** wait: written when this returns (the process may be ended right after) */
export function saveUIConfigNow(wait: boolean = false) {
    // (a damaged file that can't be copied stays as it is)
    if (configDirty && backUpDamagedFile()) {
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

/** Teslaterm's own settings of a coil */
export function getCoilSettings(coil: CoilID): CoilSettings {
    return getSessionCoil(coil)?.settings || {};
}

export function setCoilSettings(coil: CoilID, patch: Partial<CoilSettings>) {
    const session = getSessionCoil(coil);
    const identity = getCoilIdentity(coil);
    if (!session || !identity) {
        return;
    }
    session.settings = {...session.settings, ...patch};
    const config = getUIConfig();
    config.coilSettings = writeSaved(config.coilSettings, identity, session.settings, ownsName(identity)).map;
    configDirty = true;
}

export function getCoilCache(coil: CoilID): CachedCoil | undefined {
    return getSessionCoil(coil)?.cache;
}

export function setCoilCache(coil: CoilID, entry: CachedCoil) {
    const session = getSessionCoil(coil);
    const identity = getCoilIdentity(coil);
    if (!session || !identity) {
        return;
    }
    session.cache = entry;
    const config = getUIConfig();
    config.coilCache = writeSaved(config.coilCache, identity, entry, ownsName(identity)).map;
    configDirty = true;
}

/** The cached settings a simulated coil starts with: by the UD3's ID, else by the key they had when chosen */
export function findCachedCoil(key: string, uid: string | undefined): {entry: CachedCoil, name: string} | undefined {
    const cache = getUIConfig().coilCache || {};
    const found = (uid && Object.keys(cache).find((k) => cache[k].uid === uid)) || key;
    return cache[found] && {entry: cache[found], name: cache[found].coilName ?? found.replace(/ \[no ID]$/, '')};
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

/** Hash of the VMS presets last sent to the coil; undefined: not known */
export function getVMSSentHash(coil: CoilID): string | undefined {
    return getSessionCoil(coil)?.sentVMS ?? undefined;
}

export function setVMSSentHash(coil: CoilID, hash: string) {
    const session = getSessionCoil(coil);
    const identity = getCoilIdentity(coil);
    if (!session || !identity) {
        return;
    }
    session.sentVMS = hash;
    const config = getUIConfig();
    if (identity.uid) {
        config.vmsSentByID = {...config.vmsSentByID, [identity.uid]: {coilName: identity.name, hash}};
    }
    config.vmsSentHash = {...config.vmsSentHash, [vmsHashKey(identity)]: hash};
    configDirty = true;
}

const vmsHashesByID = (name: string) =>
    Object.values(getUIConfig().vmsSentByID || {}).filter((sent) => sent.coilName === name);

/** A coil without a unique ID leaves the hash by name to coils that have one */
function vmsHashKey(coil: CoilIdentity) {
    return coil.uid || vmsHashesByID(coil.name).length === 0 ? coil.name : `${coil.name} [no ID]`;
}

/**
 * The hash saved for a coil. Older versions only write the one by name: if that is none that was written with an ID,
 * what the coil holds is not known ('' = other presets than any)
 */
function readSavedVMSHash(coil: CoilIdentity): string | undefined {
    const config = getUIConfig();
    const byName = config.vmsSentHash?.[vmsHashKey(coil)];
    if (!coil.uid) {
        return byName;
    }
    const own = config.vmsSentByID?.[coil.uid];
    const sameName = vmsHashesByID(coil.name);
    if (own) {
        return byName === undefined || sameName.some((sent) => sent.hash === byName) ? own.hash : '';
    }
    return sameName.length === 0 && ownsName(coil) ? byName : undefined;
}

/** Whether the coil takes over what is saved under its name without an ID */
function ownsName(coil: CoilIdentity): boolean {
    const owner = getUIConfig().nameOwners?.[coil.name];
    return coil.uid !== undefined && (owner === undefined || owner === coil.uid);
}

/**
 * A coil told its name (and ID): what older versions saved under the name becomes its own (the first coil with that
 * name), and its entries go under its current name. Then the session starts with what is saved. `shared`: another open
 * coil has the same saved data.
 */
export function coilIdentified(coil: CoilID, shared: boolean) {
    const session = getSessionCoil(coil);
    const identity = getCoilIdentity(coil);
    if (!session || !identity) {
        return;
    }
    const config = getUIConfig();
    if (identity.uid) {
        const owner = ownsName(identity);
        for (const [name, uid] of Object.entries(config.nameOwners || {})) {
            if (uid === identity.uid && name !== identity.name) {
                // Renamed elsewhere
                delete config.nameOwners[name];
            }
        }
        if (config.nameOwners?.[identity.name] === undefined) {
            config.nameOwners = {...config.nameOwners, [identity.name]: identity.uid};
            configDirty = true;
        }
        const songs = Object.values(config.mixerStateBySong);
        if (owner) {
            for (const map of [config.coilSettings, config.coilCache, ...songs.map((song) => song.coilSettings)]) {
                configDirty = adoptSaved<object>(map, identity) || configDirty;
            }
            const hash = readSavedVMSHash(identity);
            if (hash && !config.vmsSentByID?.[identity.uid]) {
                config.vmsSentByID = {...config.vmsSentByID, [identity.uid]: {coilName: identity.name, hash}};
            }
        }
        moveSavedData(identity);
    }
    session.settings ??= structuredClone(readSaved(config.coilSettings, identity)) ?? {};
    session.cache ??= readSaved(config.coilCache, identity);
    if (session.sentVMS === undefined) {
        session.sentVMS = shared ? null : readSavedVMSHash(identity) ?? null;
    }
}

/** The entries of a coil with an ID go under its current name, where older versions look for them */
function moveSavedData(coil: CoilIdentity) {
    const config = getUIConfig();
    for (const map of [config.coilSettings, config.coilCache]) {
        configDirty = moveToName<object>(map, coil) !== undefined || configDirty;
    }
    for (const song of Object.values(config.mixerStateBySong)) {
        const moved = moveToName(song.coilSettings, coil);
        if (moved) {
            configDirty = true;
            if (song.sync?.coils) {
                song.sync.coils = song.sync.coils.map((key) => key === moved.from ? moved.to : key);
            }
        }
    }
    const sent = config.vmsSentByID?.[coil.uid];
    if (sent && sent.coilName !== coil.name) {
        const oldName = sent.coilName;
        config.vmsSentByID[coil.uid] = {...sent, coilName: coil.name};
        config.vmsSentHash = {...config.vmsSentHash, [coil.name]: sent.hash};
        const other = Object.values(config.vmsSentByID).find((s) => s.coilName === oldName);
        if (other) {
            config.vmsSentHash[oldName] = other.hash;
        } else {
            delete config.vmsSentHash[oldName];
        }
        configDirty = true;
    }
}

/**
 * A coil without a unique ID was renamed (ud_name) while connected (those with one: coilIdentified). Its data is found by
 * the name, so it goes to the new one, unless there is data under that already. `keepOld`: another coil without an ID
 * has the old name, so the data is copied instead.
 */
export function renameCoilData(coil: CoilID, oldName: string, keepOld: boolean) {
    const config = getUIConfig();
    const identity = getCoilIdentity(coil);
    if (!identity) {
        return;
    }
    configDirty = true;
    if (identity.uid) {
        return;
    }
    const old: CoilIdentity = {name: oldName};
    const move = <T extends object>(map: ByCoil<T> | undefined): {map: ByCoil<T> | undefined, from?: string, to?: string} => {
        const from = savedKey(map, old);
        if (from === undefined || savedKey(map, identity) !== undefined) {
            return {map};
        }
        const written = writeSaved(map, identity, structuredClone(map[from]) as T, false);
        if (!keepOld) {
            delete written.map[from];
        }
        return {from, map: written.map, to: written.key};
    };
    config.coilSettings = move(config.coilSettings).map;
    config.coilCache = move(config.coilCache).map;
    const hash = config.vmsSentHash?.[oldName];
    if (hash !== undefined && config.vmsSentHash[identity.name] === undefined) {
        config.vmsSentHash[identity.name] = hash;
        if (!keepOld) {
            delete config.vmsSentHash[oldName];
        }
    }
    for (const song of Object.values(config.mixerStateBySong)) {
        const {map, from, to} = move(song.coilSettings);
        song.coilSettings = map;
        if (from !== undefined && song.sync?.coils) {
            song.sync.coils = [...new Set(song.sync.coils.flatMap((key) =>
                key !== from ? [key] : keepOld ? [from, to] : [to]))];
        }
    }
}

/** Before a song's settings are used: coils with an ID adopt what an older version saved under their name */
export function adoptSongSettings(mediaFile: string, coils: Iterable<CoilID>) {
    const map = getUIConfig().mixerStateBySong[mediaFile]?.coilSettings;
    const identities = [...coils].map(getCoilIdentity).filter((coil) => coil?.uid);
    for (const coil of [...identities.filter(ownsName), ...identities]) {
        configDirty = adoptSaved(map, coil) || configDirty;
    }
}

/**
 * A coil's mixer settings for a song, for all that happens in this session. The first time they are the saved ones in
 * `saved` (default: Teslaterm's for the song)
 */
export function getSongCoilSettings(
    mediaFile: string, coil: CoilID, saved: SavedMixerState = getDefaultVolumes(mediaFile),
): CoilMixerState | undefined {
    const session = getSessionCoil(coil);
    const identity = getCoilIdentity(coil);
    if (session && identity && session.songs.get(mediaFile) === undefined) {
        session.songs.set(mediaFile, structuredClone(readSaved(saved.coilSettings, identity)) ?? null);
    }
    return session?.songs.get(mediaFile) ?? undefined;
}

/** Puts a coil's settings into a song's saved ones (in place) and into the session; returns their key */
export function setSongCoilSettings(
    mediaFile: string, coil: CoilID, saved: SavedMixerState, settings: CoilMixerState,
): string | undefined {
    getSessionCoil(coil)?.songs.set(mediaFile, structuredClone(settings));
    const identity = getCoilIdentity(coil);
    if (!identity) {
        return undefined;
    }
    const {map, key} = writeSaved(saved.coilSettings, identity, settings, ownsName(identity));
    saved.coilSettings = map;
    return key;
}

/** The key of the coil's entry in a song's saved settings */
export function songCoilKey(saved: SavedMixerState, coil: CoilID): string | undefined {
    const identity = getCoilIdentity(coil);
    return identity && savedKey(saved.coilSettings, identity);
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
    copySessionSong(mediaFile, savedAs);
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
        const settings = updateVolume(key.channel, getSongCoilSettings(mediaFile, key.coil), update);
        const coilKey = setSongCoilSettings(mediaFile, key.coil, newDefaults, settings);
        if (coilKey !== undefined) {
            // From now on the file's settings for this coil are older
            newDefaults.sync = {
                ...newDefaults.sync, coils: [...new Set([...(newDefaults.sync?.coils || []), coilKey])],
            };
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
