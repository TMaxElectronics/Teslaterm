import {createHash} from "crypto";
import * as fs from "fs";
import * as path from "path";
import {UD3ConnectionType} from "../common/constants";
import {PHYSICAL_MIXER_TYPES} from "../common/Options";

/*
 * A damaged tt-ui-config.json (edited by hand, cut off by a crash, broken by a sync tool) must not keep Teslaterm from
 * starting. What has a wrong type is taken out here, so that UIConfigHandler.ts fills in its defaults as for a file
 * of an older version; everything else in the file stays. The file as it was is copied next to it once
 * (backupSettingsFile) before Teslaterm writes it again.
 */

// 'string' etc.: a value of that type. A function: whether the value is fine. {...}: an object; its listed fields are
// checked if they are there, others are left alone. list / map: every entry of an array / object is checked, wrong ones
// are taken out (with `keepPlaces` replaced by that, for lists whose positions count), as are entries without `needs`
type Shape = 'string' | 'number' | 'boolean' | 'array' | ((value: unknown) => boolean) | {[field: string]: Shape} | Entries;

class Entries {
    constructor(
        public readonly kind: 'list' | 'map', public readonly shape: Shape,
        public readonly options: {needs?: string[], keepPlaces?: unknown} = {},
    ) {
    }
}

const list = (shape: Shape, options?: Entries['options']) => new Entries('list', shape, options);
const map = (shape: Shape, options?: Entries['options']) => new Entries('map', shape, options);

export function isPlainObject(value: unknown): value is {[key: string]: unknown} {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value without what doesn't fit; undefined if it doesn't fit itself. problems: gets the places */
function fit(value: unknown, shape: Shape, place: string, problems: string[]): unknown {
    const wrong = (): undefined => {
        // (null is how JSON writes a number that is none, like an emptied number field)
        if (value !== null || typeof shape === 'object') {
            problems.push(place);
        }
        return undefined;
    };
    if (typeof shape === 'function') {
        return shape(value) ? value : wrong();
    } else if (shape === 'array') {
        return Array.isArray(value) ? value : wrong();
    } else if (typeof shape === 'string') {
        return typeof value === shape ? value : wrong();
    } else if (shape instanceof Entries) {
        const {needs = [], keepPlaces} = shape.options;
        const fitEntry = (entry: unknown, key: string | number) => {
            const fitted = fit(entry, shape.shape, `${place}[${key}]`, problems);
            const missing = isPlainObject(fitted) && needs.find((field) => fitted[field] === undefined);
            if (missing) {
                problems.push(`${place}[${key}].${missing}`);
            }
            return missing ? undefined : fitted;
        };
        if (shape.kind === 'list') {
            return !Array.isArray(value) ? wrong() :
                value.map((entry, i) => fitEntry(entry, i) ?? keepPlaces).filter((entry) => entry !== undefined);
        }
        return !isPlainObject(value) ? wrong() : Object.fromEntries(
            Object.entries(value).map(([key, entry]) => [key, fitEntry(entry, key)])
                .filter(([, entry]) => entry !== undefined),
        );
    }
    if (!isPlainObject(value)) {
        return wrong();
    }
    const result = {...value};
    for (const [field, fieldShape] of Object.entries(shape)) {
        if (value[field] !== undefined) {
            const fitted = fit(value[field], fieldShape, place ? `${place}.${field}` : field, problems);
            if (fitted === undefined) {
                delete result[field];
            } else {
                result[field] = fitted;
            }
        }
    }
    return result;
}

const SERIAL: Shape = {
    autoProductID: 'string', autoVendorID: 'string', autoconnect: 'boolean', baudrate: 'number', serialPort: 'string',
};
const UDP: Shape = {remoteDesc: 'string', remoteIP: 'string', udpMinPort: 'number', useDesc: 'boolean'};
const SIMULATOR: Shape = {
    ownProgram: 'boolean', program: 'string', release: 'string', simSource: 'string', sourceFolder: 'string',
    wslDistro: 'string',
};
const TARGET: Shape = {
    serialOptions: SERIAL,
    simOptions: {
        ...SIMULATOR, cachedCoil: 'string', cachedCoilID: 'string', configFile: 'string', configSource: 'string',
        writeBack: 'boolean',
    },
    type: (type) => typeof type === 'number' && UD3ConnectionType[type] !== undefined,
    udpOptions: UDP,
};
const ADVANCED: Shape = {
    enableMIDIInput: 'boolean',
    midiOptions: {bonjourName: 'string', localName: 'string', port: 'number', runMidiServer: 'boolean'},
    mixerOptions: {ip: 'string', port: 'number', type: (type) => PHYSICAL_MIXER_TYPES.includes(type as number)},
    netSidOptions: {enabled: 'boolean', port: 'number'},
    sidSongLengthsFile: 'string',
    vmsFile: 'string',
};
const SYNCED: Shape = {
    advancedOptions: ADVANCED,
    centralTelemetry: list('string'),
    colorPalette: 'string',
    connectionList: list(TARGET),
    // (of older versions)
    connectionPresets: list({name: 'string', options: {connectionType: 'number', options: {...SERIAL, ...UDP}}}),
    darkMode: 'boolean',
    favourites: list({id: 'string', name: 'string', target: TARGET}),
    lastConnectOptions: TARGET,
    lastSimulator: SIMULATOR,
    midiDrumPrograms: list('number'),
    midiPrograms: list('string', {keepPlaces: ''}),
    qcwOptions: {simpleRamp: {commonOptions: {}}},
    setups: list({advanced: ADVANCED, id: 'string', name: 'string', targets: list(TARGET)}),
    showmodeOptions: {
        ignoreFaderTouch: 'boolean',
        precount: {
            delayMs: 'number', enabled: 'boolean', numBeats: 'number', ontimePercent: 'number',
            useMIDIQuarters: 'boolean', volumePercent: 'number',
        },
        saveMixerToMIDI: 'boolean',
        skipInitialSilence: 'boolean',
    },
};
// (the lists by channel have gaps, which JSON writes as null)
const MIXER: Shape = {channelSettings: 'array', coilName: 'string', masterSetting: {}, sidSpecialSettings: {}, uid: 'string'};
const RELEASE: Shape = {
    assets: list({name: 'string', sizeBytes: 'number', url: 'string'}, {needs: ['name', 'url']}), notes: 'string',
    publishedAt: 'string', tag: 'string', url: 'string', version: 'string',
};
const REMEMBERED = list({key: 'string', name: 'string'}, {needs: ['key']});
const isParameter = (value: unknown) => Array.isArray(value) && typeof value[0] === 'string';
const FULL: {[field: string]: Shape} = {
    coilCache: map(
        {coilName: 'string', config: list(isParameter), savedAt: 'string', uid: 'string'}, {needs: ['config', 'savedAt']},
    ),
    coilSettings: map({
        coilName: 'string', stereo: {position: 'number', slope: 'number', width: 'number'}, uid: 'string',
    }),
    lastSentVMS: {content: 'string', name: 'string'},
    lastSimProgram: 'string',
    mixerStateBySong: map({
        channelGlides: 'array', channelPans: 'array', channelPrograms: 'array', coilSettings: map(MIXER), cueMs: 'number',
        masterSettings: MIXER, stopMs: 'number', sustainOff: 'array',
        sync: {changedAt: 'number', coils: list('string'), file: 'string'},
    }),
    nameOwners: map('string'),
    simSourceFolder: 'string',
    syncedConfig: SYNCED,
    updates: {
        appLatest: RELEASE, appRepo: 'string', dismissedFibernet: REMEMBERED, dismissedUD3: REMEMBERED,
        enabled: 'boolean', fibernetLatest: RELEASE, fibernetNoVersionShown: REMEMBERED, fibernetRepo: 'string',
        firmwareLatest: RELEASE, firmwareRepo: 'string', lastAttempt: 'number', lastCheck: 'number',
        lastSeen: map({key: 'string', name: 'string', seenAt: 'string', version: {}},
            {needs: ['key', 'name', 'seenAt', 'version']}),
        noVersionShown: REMEMBERED, skippedApp: list('string'), skippedFibernet: list('string'),
        skippedFirmware: list('string'),
    },
    vmsSentByID: map({coilName: 'string', hash: 'string'}, {needs: ['coilName', 'hash']}),
    vmsSentHash: map('string'),
};

/** What the settings file holds, without what has a wrong type; problems: where that was */
export function removeWrongTypes(content: unknown): {content: {[field: string]: any}, problems: string[]} {
    const problems: string[] = [];
    if (!isPlainObject(content)) {
        return {content: {}, problems: ['the whole file']};
    }
    // Files of the first versions are what is under "syncedConfig" now
    const fitted = fit(content, 'syncedConfig' in content ? FULL : {...SYNCED as object, ...FULL}, '', problems) as any;
    if ('syncedConfig' in content) {
        fitted.syncedConfig ??= {};
    }
    // Two parts that are only useful as a whole
    if (fitted.lastSentVMS && (!fitted.lastSentVMS.name || fitted.lastSentVMS.content === undefined)) {
        delete fitted.lastSentVMS;
    }
    for (const field of ['firmwareLatest', 'appLatest', 'fibernetLatest']) {
        const release = fitted.updates?.[field];
        if (release && !(release.version && release.assets)) {
            delete fitted.updates[field];
        }
    }
    return {content: fitted, problems};
}

/**
 * Copies a settings file as it is next to it, once per content; returns the copy's name (undefined: there is nothing in
 * the file). Throws if that doesn't work
 */
export function backupSettingsFile(file: string): string | undefined {
    const content = fs.readFileSync(file);
    if (content.toString('utf-8').trim() === '') {
        return undefined;
    }
    const {dir, name, ext} = path.parse(file);
    const copy = `${name}.damaged-${createHash('sha256').update(content).digest('hex').substring(0, 8)}${ext}`;
    const target = path.join(dir, copy);
    if (!fs.existsSync(target)) {
        fs.writeFileSync(target, content);
    }
    return copy;
}
