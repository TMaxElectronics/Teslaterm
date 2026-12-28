import * as crypto from "crypto";
import {app, dialog} from "electron";
import * as fs from "fs";
import * as path from "path";
import {CoilID} from "../../common/constants";
import {DroppedFile} from "../../common/IPCConstantsToMain";
import {ToastSeverity, VMSSessionState, VMSUploadProblem} from "../../common/IPCConstantsToRenderer";
import {FullVMSData} from "../../common/vms/VMS";
import {loadVMSFromFile, TCF_SUFFIX, vmsBaseName, vmsToTCF} from "../../common/vms/VMSFileIO";
import {builtInDefaultMap} from "../../common/vms/VMSTemplates";
import {enforceMinPeriod, MIN_PERIOD_MS} from "../../common/vms/VMSOperations";
import {getCoilCommands, getConnectedCoils, getMixer, getOptionalUD3Connection} from "../connection/connection";
import {getUD3State, setUD3State} from "../connection/telemetry/UD3State";
import {askUser} from "../ipc/AppQuestion";
import {ipcs} from "../ipc/IPCProvider";
import {mainWindow} from "../main_electron";
import {previewRouter} from "../preview/PreviewRouter";
import {getUIConfig, getVMSSentHash, setUIConfig, setVMSSentHash} from "../UIConfigHandler";
import {sendBlocks} from "./VMSWireSerializer";
import {countVMSBlockFrames, parseVMSFrames} from "../../common/vms/VMSWireParser";
import {
    programsUsingBurst,
    programsUsingPartialNoise,
    programsUsingPortamento,
    usesRangeScale,
    withoutRangeScale,
} from "../../common/vms/VMSRanges";
import {getSessionCoil} from "../connection/SessionCoils";
import {CoilVMSSupport, vmsSupportOf} from "./VMSCoilSupport";
import {convertOldJumps, JumpConversion, usesDelayBlocks} from "../../common/vms/VMSDelays";
import {applyLayout} from "../../common/vms/VMSLayout";
import {isDrumProgram} from "../../common/vms/GMDrums";

/*
 * The VMS presets of this Teslaterm session (docs 04). Teslaterm starts with the file chosen in the advanced options
 * (or the example presets that come with it); opening another file replaces it until Teslaterm is restarted. The coils are assumed to
 * hold the same presets: the editor edits these, and leaving the editor sends changes to the coils.
 *
 * Teslaterm remembers per coil (UD3 name) a hash of what it last sent there, and asks on connect if that differs. The
 * user can also read the coil's presets back over MIN, replacing the session presets.
 */

interface Session {
    programs: FullVMSData;
    name: string;
    // File the presets came from; saving writes there if it is a .tcf
    path?: string;
    // .tcf content at load / last save, to know about unsaved changes
    savedTcf: string;
    // The presets that come with Teslaterm (the shipped example, or the code's default if it can't be read), also
    // after edits until they are saved to a file. Never written back: saving asks for a new file
    builtIn: boolean;
}

// Set below, once the example file is known (initSessionVMS sets it again at startup)
let session: Session;
let loadId = 0;

/*
 * The example presets that ship with Teslaterm (user 2026-12-28: "this should be the shipped default, and read only"):
 * what a fresh Teslaterm starts with, and what it falls back to when the file from the advanced options can't be read.
 * Inside app.asar in a packaged build (fs reads it there); from the source folder it is the file in assets.
 */
const EXAMPLE_FILE = path.join(app.getAppPath(), 'assets', 'vms-presets', 'Example VMS.tcf');
let exampleCache: {name: string, programs: FullVMSData} | null | undefined;

function loadExample() {
    if (exampleCache === undefined) {
        try {
            const loaded = loadVMSFromFile(path.basename(EXAMPLE_FILE), fs.readFileSync(EXAMPLE_FILE).toString());
            if (!loaded) {
                throw new Error('not a VMS preset file');
            }
            const [name, programs, oldJumps] = loaded;
            // As any other file (it loads without changes as shipped)
            if (oldJumps) {
                convertOldJumps(programs);
            }
            enforceMinPeriod(programs);
            exampleCache = {name, programs};
        } catch (e) {
            console.error('Loading the example VMS presets', EXAMPLE_FILE, e);
            exampleCache = null;
        }
    }
    return exampleCache ? {name: exampleCache.name, programs: structuredClone(exampleCache.programs)} : undefined;
}

/** Is this the shipped example file (it is never written to) */
function isExampleFile(file: string | undefined) {
    if (!file) {
        return false;
    }
    const norm = (f: string) => process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f);
    return norm(file) === norm(EXAMPLE_FILE);
}

function defaultSession(): Session {
    const example = loadExample();
    const name = example?.name ?? 'Built-in default';
    const programs = example?.programs ?? builtInDefaultMap();
    return {builtIn: true, name, programs, savedTcf: vmsToTCF(programs)};
}

session = defaultSession();

/**
 * What the coils get from these presets (positions in the editor don't matter). A coil whose firmware has no range
 * scales gets scaled ranges multiplied out and cut, one without Delay blocks gets them as Jumps: a different hash, so
 * they are sent again after a firmware update.
 */
function wireHash(programs: FullVMSData, support?: CoilVMSSupport) {
    const stripped = programs.map((p) => ({
        ...p,
        maps: p.maps.map((m) => ({...m, blocks: m.blocks.map(({visualX, visualY, ...rest}) => rest)})),
    }));
    let hash = crypto.createHash('sha1').update(JSON.stringify(stripped)).digest('hex');
    if (support && !support.rangeScale && usesRangeScale(programs)) {
        hash += ':unscaled';
    }
    if (support && !support.delayBlock && usesDelayBlocks(programs)) {
        hash += ':nodelay';
    }
    return hash;
}

// Firmware hints already shown in this session (coil name, what, presets)
const firmwareHintsShown = new Set<string>();

function programLabel(programs: FullVMSData, index: number) {
    return `${index} "${programs[index].name}"`;
}

function listText(items: string[], max: number) {
    return items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
}

/** Tells the user once what of these presets the coil's (older) UD3 firmware can't do */
function showFirmwareLimits(coil: CoilID, coilName: string, programs: FullVMSData, support: CoilVMSSupport) {
    const hash = wireHash(programs);
    const once = (what: string, message: string) => {
        const key = `${getSessionCoil(coil)?.id}|${what}|${hash}`;
        if (!firmwareHintsShown.has(key)) {
            firmwareHintsShown.add(key);
            ipcs.coilMisc(coil).openToast('VMS presets', message, ToastSeverity.warning, `vms-firmware-${what}`);
        }
    };
    if (!support.rangeScale) {
        const {cuts} = withoutRangeScale(programs);
        if (cuts.length > 0) {
            const byProgram = new Map<number, number[]>();
            for (const cut of cuts) {
                byProgram.set(cut.programIndex, [...(byProgram.get(cut.programIndex) || []), cut.blockId]);
            }
            const where = [...byProgram.entries()].map(([index, blocks]) =>
                `program ${programLabel(programs, index)} (block${blocks.length > 1 ? 's' : ''} ` +
                `${blocks.map((b) => '#' + b).join(', ')})`);
            once('range', `The older UD3 firmware of ${coilName} cuts large VMS ranges to ±2047 units ` +
                `(${listText(where, 6)}); a firmware update fixes it.`);
        }
    }
    if (!support.portamento) {
        const used = programsUsingPortamento(programs);
        if (used.length > 0) {
            once('portamento', `The older UD3 firmware of ${coilName} has no portamento, so "Glide" does nothing in ` +
                `program${used.length > 1 ? 's' : ''} ${listText(used.map((i) => programLabel(programs, i)), 6)}.`);
        }
    }
    if (!support.burst) {
        const used = programsUsingBurst(programs);
        if (used.length > 0) {
            once('burst', `The older UD3 firmware of ${coilName} has no burst length, so bursts play continuously ` +
                `in program${used.length > 1 ? 's' : ''} ${listText(used.map((i) => programLabel(programs, i)), 6)}; ` +
                'a firmware update fixes it.');
        }
    }
    if (!support.noiseDepth) {
        const used = programsUsingPartialNoise(programs);
        if (used.length > 0) {
            once('noise', `The older UD3 firmware of ${coilName} plays noise nearly on or off, so it sounds ` +
                `stronger than in the preview in program${used.length > 1 ? 's' : ''} ` +
                `${listText(used.map((i) => programLabel(programs, i)), 6)}; a firmware update fixes it.`);
        }
    }
}

export function getSessionVMS(): FullVMSData {
    return session.programs;
}

export function isSessionVMSDirty() {
    return vmsToTCF(session.programs) !== session.savedTcf;
}

function stateForRenderer(): VMSSessionState {
    return {
        builtIn: session.builtIn,
        canSave: !!session.path && session.path.toLowerCase().endsWith(TCF_SUFFIX),
        coils: getConnectedCoils().map((coil) => ({
            coil,
            name: getOptionalUD3Connection(coil)?.getUDName() || `Coil ${coil + 1}`,
        })),
        dirty: isSessionVMSDirty(),
        loadId,
        name: session.name,
        path: session.path,
        programs: session.programs,
    };
}

export function sendSessionState() {
    ipcs.misc.sendVMSState(stateForRenderer());
}

/** The presets changed: preview, program names for the track list */
function sessionChanged(edited: boolean = false) {
    const oldNames = getUIConfig().syncedConfig.midiPrograms;
    previewRouter.setVMS(session.name, session.programs);
    setUIConfig({
        midiDrumPrograms: session.programs.map((p, i) => isDrumProgram(p) ? i : -1).filter((i) => i >= 0),
        midiPrograms: session.programs.map((p) => p.name),
    });
    const names = getUIConfig().syncedConfig.midiPrograms;
    if (names.join('\n') !== oldNames.join('\n')) {
        getMixer()?.presetsChanged(oldNames, names, edited);
    }
    sendSessionState();
}

function loadFileIntoSession(name: string, content: string, filePath?: string) {
    if (isExampleFile(filePath)) {
        // The shipped example opened as a file: the read-only example presets, without a file to save to
        session = defaultSession();
        ++loadId;
        sessionChanged();
        return;
    }
    const loaded = loadVMSFromFile(name, content);
    if (!loaded) {
        throw new Error(`${name} is not a VMS preset file`);
    }
    const [baseName, programs, oldJumps] = loaded;
    // The file's content counts as saved; Delay blocks put in and blocks made slower below are an unsaved change (the
    // file is saved in the new format then)
    const savedTcf = vmsToTCF(programs);
    const jumps = oldJumps ? convertOldJumps(programs) : [];
    const changes = enforceMinPeriod(programs);
    session = {builtIn: false, name: baseName, path: filePath, programs, savedTcf};
    ++loadId;
    const shownKey = `${filePath || name}|${crypto.createHash('sha1').update(content).digest('hex')}`;
    if ((changes.length > 0 || jumps.length > 0) && !loadChangesShown.has(shownKey)) {
        loadChangesShown.add(shownKey);
        showLoadChanges(name, changes, jumps);
    }
    // A legacy file arranged by Teslaterm counts as unchanged
    sessionChanged();
}

// Files (path or name and content) whose changes at loading were shown in this session
const loadChangesShown = new Set<string>();

function linesText(lines: string[], max: number) {
    return lines.slice(0, max).join('\n') + (lines.length > max ? `\n… and ${lines.length - max} more` : '');
}

/** "Program" #12 waited 500 ms: now Delay #40 */
function jumpText(jump: JumpConversion) {
    return `"${jump.programName}" block #${jump.jumpId}: waited ${jump.waitMS} ms → ` +
        (jump.delayId === jump.jumpId ? 'is a Delay block now' : `Delay block #${jump.delayId} before it`);
}

/**
 * Tells the user once what was changed when the file was loaded: Jumps that waited got Delay blocks, blocks that were
 * too fast for the UD3 were recalculated
 */
function showLoadChanges(file: string, changes: string[], jumps: JumpConversion[]) {
    const parts: string[] = [];
    const titles: string[] = [];
    if (jumps.length > 0) {
        titles.push(`${jumps.length} Jump block${jumps.length > 1 ? 's' : ''} in ${file} waited before jumping`);
        parts.push(`A Jump now happens at once, so these Jumps that waited got a Delay block for the wait:\n\n` +
            linesText(jumps.map(jumpText), 20));
    }
    if (changes.length > 0) {
        titles.push(`${changes.length} block${changes.length > 1 ? 's' : ''} in ${file} ran faster than ` +
            `${MIN_PERIOD_MS} ms`);
        parts.push(`These blocks now run every ${MIN_PERIOD_MS} ms (the UD3's fastest), with the same curve:\n\n` +
            linesText(changes, 20));
    }
    const detail = parts.join('\n\n') + '\n\nSave the presets to keep the change in the file.';
    const show = () => mainWindow ?
        void dialog.showMessageBox(mainWindow, {
            detail, message: titles.join('; '), title: 'VMS presets', type: 'info',
        }) :
        ipcs.misc.openGenericToast('VMS', detail, ToastSeverity.info);
    // At startup the window isn't there yet
    setTimeout(show, mainWindow ? 0 : 3000);
}

/** At startup: the file from the advanced options, or the example presets */
export function initSessionVMS() {
    const file = getUIConfig().syncedConfig.advancedOptions?.vmsFile;
    if (file) {
        try {
            loadFileIntoSession(file, fs.readFileSync(file).toString(), file);
            return;
        } catch (e) {
            console.error('Loading the VMS presets from the advanced options', e);
            setTimeout(() => ipcs.misc.openGenericToast(
                'VMS', `Could not load the presets from ${file}, using the example presets: ${e}`, ToastSeverity.warning,
            ), 3000);
        }
    }
    session = defaultSession();
    sessionChanged();
}

/** The startup file in the advanced options changed: use it now, unless the current presets have unsaved changes */
export function startupFileChanged(file: string | undefined) {
    if (isSessionVMSDirty() || (file || undefined) === session.path) {
        return;
    }
    if (!file) {
        session = defaultSession();
        ++loadId;
        sessionChanged();
        return;
    }
    try {
        loadFileIntoSession(file, fs.readFileSync(file).toString(), file);
        uploadToCoils();
    } catch (e) {
        ipcs.misc.openGenericToast('VMS', `Could not load ${file}: ${e}`, ToastSeverity.warning);
    }
}

/** A preset file dropped on the window or opened: becomes the session presets and is sent to the coils */
export function loadDroppedVMS(file: DroppedFile, upload: boolean) {
    try {
        loadFileIntoSession(file.name, Buffer.from(file.bytes).toString(), file.path);
        ipcs.misc.openGenericToast('VMS', `Loaded the presets ${file.name}`, ToastSeverity.info);
        if (upload) {
            uploadToCoils();
        }
    } catch (e) {
        ipcs.misc.openGenericToast('VMS', `Failed to load ${file.name}: ${e}`, ToastSeverity.error);
        console.error(e);
    }
}

/** The editor changed the presets (sent while editing, without uploading) */
export function editSessionVMS(programs: FullVMSData) {
    // Edited example presets stay "built in" (no file to save to) until they are saved as a file
    session = {...session, programs};
    sessionChanged(true);
}

/*
 * Uploads that didn't happen (coil armed) or failed (no acknowledgement) are kept per coil and shown as a banner with
 * "Retry now" until they succeed or the coil disconnects. One that waits for the coil to be disarmed is sent as soon as
 * telemetry shows it disarmed.
 */
const uploadProblems = new Map<CoilID, VMSUploadProblem>();
const uploading = new Map<CoilID, Promise<boolean>>();
// Coils whose memory was read and held no presets: what Teslaterm sent to a UD3 of that name earlier says nothing then
const foundEmpty = new Set<CoilID>();

function setUploadProblem(coil: CoilID, problem: VMSUploadProblem | undefined) {
    if (problem) {
        uploadProblems.set(coil, problem);
    } else if (!uploadProblems.delete(coil)) {
        return;
    }
    sendUploadProblems();
}

export function sendUploadProblems() {
    ipcs.misc.sendVMSUploadProblems([...uploadProblems.values()]);
}

/**
 * Why a transfer failed, for the alarm list: a frame without an answer (withTimeout), frames dropped when the MIN
 * transport restarts (TransportFIFO.reset: no answer for a while, or the UD3 restarted), else the error's own text
 */
function transferReason(e: unknown) {
    const text = e instanceof Error ? e.message : String(e);
    if (/timeout expired|timed out/i.test(text)) {
        return 'the UD3 stopped answering';
    }
    return /resetting min fifo/i.test(text) ? 'the connection to the UD3 was interrupted' : text;
}

/*
 * The alarm list gets one entry when a transfer starts, one when it is done and a warning if it fails (user
 * 2026-12-28: "Info for transfer started & finished, warning for aborted or error"), no progress entries.
 */
function logTransfer(coil: CoilID, message: string, level: ToastSeverity = ToastSeverity.info) {
    ipcs.coilMisc(coil).openToast('VMS', message, level);
}

/** Sends the presets to one coil (unless it is armed). Resolves to true if the coil acknowledged all of them. */
function uploadTo(coil: CoilID, programs: FullVMSData): Promise<boolean> {
    // One upload per coil at a time; a second request waits for the first and then sends the current presets
    const previous = uploading.get(coil) || Promise.resolve(true);
    const next = previous.then(() => doUpload(coil, programs));
    uploading.set(coil, next);
    void next.finally(() => {
        if (uploading.get(coil) === next) {
            uploading.delete(coil);
        }
    });
    return next;
}

async function doUpload(coil: CoilID, programs: FullVMSData): Promise<boolean> {
    const connection = getOptionalUD3Connection(coil);
    if (!connection) {
        return false;
    }
    const coilName = connection.getUDName() || `Coil ${coil + 1}`;
    if (connection.getProtocolVersion() < 3.0) {
        setUploadProblem(coil, undefined);
        ipcs.coilMisc(coil).openToast('VMS', 'Please update the UD3 firmware to upload VMS presets', ToastSeverity.error);
        return false;
    }
    if (getUD3State(coil).busActive) {
        // docs 04: presets are only uploaded while the coil is disarmed
        setUploadProblem(coil, {coil, coilName, reason: 'armed'});
        ipcs.misc.sendVMSProgress({
            detail: 'The coil is armed; the presets will be sent when it is disarmed.',
            current: 0, operation: 'upload', state: 'error', target: coilName, total: 1,
        });
        return false;
    }
    const support = vmsSupportOf(coil);
    const hash = wireHash(programs, support);
    showFirmwareLimits(coil, coilName, programs, support);
    let lastCurrent = 0;
    let lastTotal = 1;
    const name = session.name;
    logTransfer(coil, `Sending the presets "${name}"`);
    ipcs.misc.sendVMSProgress({
        current: 0, operation: 'upload', state: 'running', target: coilName, total: 1,
    });
    try {
        await sendBlocks(programs, connection, (current, total) => {
            lastCurrent = current;
            lastTotal = total;
            ipcs.misc.sendVMSProgress({
                current, operation: 'upload', state: 'running', target: coilName, total,
            });
        });
    } catch (e) {
        console.error('Sending the VMS presets to', coilName, e);
        ipcs.misc.sendVMSProgress({
            detail: String(e), current: 0, operation: 'upload', state: 'error', target: coilName, total: 1,
        });
        const lost = getOptionalUD3Connection(coil) !== connection;
        if (!lost) {
            setUploadProblem(coil, {coil, coilName, detail: String(e), reason: 'failed'});
        }
        logTransfer(coil, `Sending the presets "${name}" failed: ${lost ? 'the connection was lost' :
            transferReason(e)}`, ToastSeverity.warning);
        return false;
    }
    setVMSSentHash(coil, hash);
    foundEmpty.delete(coil);
    setUploadProblem(coil, undefined);
    ipcs.misc.sendVMSProgress({
        current: lastCurrent, operation: 'upload', state: 'done', target: coilName, total: lastTotal,
    });
    logTransfer(coil, `Sent the presets "${name}"`);
    return true;
}

/** Sends the presets to every connected coil that doesn't have them yet */
export function uploadToCoils() {
    for (const coil of getConnectedCoils()) {
        const name = getOptionalUD3Connection(coil)?.getUDName();
        const hash = wireHash(session.programs, vmsSupportOf(coil));
        if (name && (getVMSSentHash(coil) !== hash || uploadProblems.has(coil) || foundEmpty.has(coil))) {
            void uploadTo(coil, session.programs);
        }
    }
}

/** Uploads the editor's presets to one coil or to every connected coil, sequentially. */
export async function uploadSessionTo(target: CoilID | 'all', programs: FullVMSData) {
    editSessionVMS(programs);
    const coils = target === 'all' ? getConnectedCoils() : [target];
    if (coils.length === 0) {
        ipcs.misc.sendVMSProgress({
            detail: 'No coils are connected.', current: 0, operation: 'upload', state: 'error', target: 'All coils', total: 1,
        });
        return;
    }
    for (const coil of coils) {
        await uploadTo(coil, programs);
    }
}

/** "Retry now" on the banner. For an armed coil this disarms it first (the user asked for it on the banner). */
export async function retryUpload(coil: CoilID) {
    if (getUD3State(coil).busActive) {
        await getCoilCommands(coil).busOff();
        // No longer waiting for the disarm: otherwise busStateChanged would send the presets a second time
        setUploadProblem(coil, undefined);
        // Telemetry shows the new state a moment later; the upload doesn't wait for it
        setUD3State(coil, {...getUD3State(coil), busActive: false});
    }
    await uploadTo(coil, session.programs);
    // The banner re-enables its button with the current list, also if nothing changed
    sendUploadProblems();
}

/** Telemetry: the coil's bus state changed. An upload that waited for it to be disarmed is sent now. */
export function busStateChanged(coil: CoilID, busActive: boolean) {
    if (!busActive && uploadProblems.get(coil)?.reason === 'armed') {
        void retryUpload(coil);
    }
}

/** The coil disconnected: nothing to retry there any more (it is checked again at the next connect) */
export function coilDisconnected(coil: CoilID) {
    foundEmpty.delete(coil);
    setUploadProblem(coil, undefined);
}

/**
 * A coil connected: ask if it may hold other presets than Teslaterm's. hashOnly (quick reconnect, the UD3 did not
 * restart): only what Teslaterm last sent is compared, the UD3's memory is not read
 */
export function checkCoilVMS(coil: CoilID, hashOnly: boolean = false) {
    // Keep the editor's coil dropdowns current when a coil connects
    sendSessionState();
    const connection = getOptionalUD3Connection(coil);
    const name = connection?.getUDName();
    if (!name) {
        return;
    }
    if (getVMSSentHash(coil) !== wireHash(session.programs, vmsSupportOf(coil))) {
        ipcs.misc.askVMSSync({coil, coilName: name, known: getVMSSentHash(coil) !== undefined, vmsName: session.name});
        return;
    }
    // The hash only says what Teslaterm last sent to this UD3: its memory may have been erased since (reflash)
    if (!hashOnly) {
        void checkCoilVMSEmpty(coil, connection, name);
    }
}

/** Reads the coil's presets back (MIN) and asks to send them if it holds no blocks at all */
async function checkCoilVMSEmpty(coil: CoilID, connection: ReturnType<typeof getOptionalUD3Connection>, name: string) {
    if (connection.getProtocolVersion() < 3.0) {
        return;
    }
    let blocks: number;
    try {
        blocks = countVMSBlockFrames(await connection.readVMSFrames());
    } catch (e) {
        // No readback (plain serial, older firmware) or one already running: keep trusting the hash
        console.log('VMS readback on connect not possible for', name, e);
        return;
    }
    if (blocks === 0 && getOptionalUD3Connection(coil) === connection) {
        foundEmpty.add(coil);
        ipcs.misc.askVMSSync({coil, coilName: name, empty: true, known: true, vmsName: session.name});
    }
}

export async function answerVMSSync(coil: CoilID, send: boolean) {
    if (send) {
        await uploadTo(coil, session.programs);
    }
}

/** Read the presets that are stored on a coil and make them the session presets. */
export async function loadVMSFromCoil(coil: CoilID) {
    const connection = getOptionalUD3Connection(coil);
    if (!connection) {
        ipcs.coilMisc(coil).openToast('VMS', 'The coil is not connected', ToastSeverity.error);
        return;
    }
    const coilName = connection.getUDName() || `Coil ${coil + 1}`;
    logTransfer(coil, `Loading the presets from ${coilName}`);
    ipcs.misc.sendVMSProgress({
        current: 0, operation: 'download', state: 'running', target: coilName, total: 0,
    });
    try {
        const frames = await connection.readVMSFrames();
        const programs = parseVMSFrames(frames);
        if (programs.length === 0) {
            foundEmpty.add(coil);
            ipcs.misc.sendVMSProgress({
                current: 0, operation: 'download', state: 'done', target: coilName, total: 0,
            });
            ipcs.coilMisc(coil).openToast('VMS', `${coilName} holds no VMS presets to load`, ToastSeverity.info);
            return;
        }
        // Older firmware: its Jumps wait their period first. As Delay blocks, as Teslaterm has them now
        const support = vmsSupportOf(coil);
        const jumps = support.delayBlock ? [] : convertOldJumps(programs);
        if (jumps.length > 0) {
            programs.forEach((p) => p.maps.forEach(applyLayout));
        }
        session = {
            builtIn: false,
            name: `From ${coilName}`,
            programs,
            savedTcf: vmsToTCF(programs),
        };
        ++loadId;
        sessionChanged();
        setVMSSentHash(coil, wireHash(programs, support));
        setUploadProblem(coil, undefined);
        ipcs.misc.sendVMSProgress({
            current: 1, operation: 'download', state: 'done', target: coilName, total: 1,
        });
        ipcs.coilMisc(coil).openToast('VMS', `Loaded ${programs.length} VMS program${programs.length > 1 ? 's' : ''} ` +
            `from ${coilName}` +
            (jumps.length > 0 ? `; ${jumps.length} waiting Jump${jumps.length > 1 ? 's' : ''} of its older ` +
                `firmware now ${jumps.length > 1 ? 'have' : 'has'} a Delay block` : ''),
            ToastSeverity.info);
    } catch (e) {
        console.error('Loading the VMS presets from', coilName, e);
        ipcs.misc.sendVMSProgress({
            detail: String(e), current: 0, operation: 'download', state: 'error', target: coilName, total: 1,
        });
        logTransfer(coil, `Loading the presets from ${coilName} failed: ${transferReason(e)}`, ToastSeverity.warning);
    }
}

/** Saves the presets; asks for a file name if `saveAs` or if they don't come from a .tcf file */
export async function saveSessionVMS(programs: FullVMSData, saveAs: boolean): Promise<boolean> {
    session = {...session, programs};
    let target = !saveAs && session.path?.toLowerCase().endsWith(TCF_SUFFIX) ? session.path : undefined;
    if (!target) {
        const result = await dialog.showSaveDialog(mainWindow, {
            // The example presets: a new file next to the user's documents, never the shipped one
            defaultPath: session.builtIn ? path.join(app.getPath('documents'), `My ${session.name}${TCF_SUFFIX}`) :
                vmsBaseName(session.name) + TCF_SUFFIX,
            filters: [{extensions: ['tcf'], name: 'Teslaterm config file'}],
            title: 'Save the VMS presets',
        });
        if (result.canceled || !result.filePath) {
            sessionChanged();
            return false;
        }
        target = result.filePath;
    }
    if (isExampleFile(target)) {
        ipcs.misc.openGenericToast('VMS', 'The example presets that come with Teslaterm can\'t be overwritten; ' +
            'choose another file name.', ToastSeverity.warning);
        sessionChanged();
        return false;
    }
    try {
        const content = vmsToTCF(programs);
        await fs.promises.writeFile(target, content);
        session = {...session, builtIn: false, name: vmsBaseName(target), path: target, savedTcf: content};
        ipcs.misc.openGenericToast('VMS', `Saved ${target}`, ToastSeverity.info);
        sessionChanged();
        return true;
    } catch (e) {
        ipcs.misc.openGenericToast('VMS', `Saving failed: ${e}`, ToastSeverity.error);
        sessionChanged();
        return false;
    }
}

/** Before quitting: offer to save unsaved changes. Returns false if quitting should be cancelled. */
export async function confirmQuitWithVMS(): Promise<boolean> {
    if (!isSessionVMSDirty()) {
        return true;
    }
    const answer = await askUser({
        buttons: ['Save…', 'Don\'t save', 'Cancel'],
        cancelId: 2,
        defaultId: 0,
        detail: 'The coils keep the changed presets until other presets are sent to them.',
        message: `Save the changes to the VMS presets "${session.name}"?`,
        title: 'VMS presets',
    });
    if (answer.response === 0) {
        return saveSessionVMS(session.programs, false);
    }
    return answer.response === 1;
}
