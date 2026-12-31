import {resetMasterOntime} from "../ipc/sliders";
import {getUD3State, setUD3State} from "./telemetry/UD3State";
import {checkCoilVMS, coilDisconnected, startupFileChanged} from "../vms/SessionVMS";
import {resumeSignalMonitor} from "../ipc/signals";
import {resumeTelemetryStream, startTelemetryStream, stopTelemetryStream} from "../ipc/telemetry";
import {getOfflineSimulatedCoils} from "../preview/PreviewState";
import {CoilID, isSimulatorType, UD3ConnectionType} from "../../common/constants";
import {FlightEventType} from "../../common/FlightRecorderTypes";
import {ConnectionStatus, IPC_CONSTANTS_TO_RENDERER, ToastSeverity} from "../../common/IPCConstantsToRenderer";
import {PlayerActivity} from "../../common/MediaTypes";
import {ConnectionTarget, ConnectRequest, fixSimOptions, PLAIN_SERIAL_PROBLEM, toUD3Options} from "../../common/ConnectionConfig";
import {AdvancedOptions} from "../../common/Options";
import {MultiConnectionOptions, SingleConnectionOptions} from "../../common/SingleConnectionOptions";
import {sleep} from "../../common/helper";
import {ipcs, processIPC} from "../ipc/IPCProvider";
import * as media from "../media/media_player";
import {media_state, resetMediaPlayer} from "../media/media_player";
import {MixerState} from "../media/mixer/MixerState";
import {clearMidiFile} from "../midi/midi_file";
import {previewRouter} from "../preview/PreviewRouter";
import {clearSidFile} from "../sid/sid";
import {coilIdentified, renameCoilData, setUIConfig} from "../UIConfigHandler";
import {CommandInterface} from "./commands";
import {ExtraConnections} from "./ExtraConnections";
import {getFlightRecorder} from "./flightrecorder/FlightRecorder";
import {IConnectionState} from "./state/IConnectionState";
import {Idle} from "./state/Idle";
import {resetAllAlarms} from "./telemetry/Alarms";
import {clearConnectSteps, connectDone, connectStep} from "./ConnectSteps";
import {clearFibernetLinks} from "./FibernetLink";
import {checkSimulators} from "./simulator/SimBuild";
import {stopAllSimulators} from "./simulator/Simulator";
import {needsMissingWSL} from "./simulator/WSL";
import {
    closeSessionCoils, getCoilIdentity, getSessionCoil, identifySessionCoil, openSessionCoil,
} from "./SessionCoils";
import {sendStereoToUD3} from "./StereoSync";
import {requestConfig} from "./telemetry/TelemetryFrame";
import {UD3Connection} from "./types/UD3Connection";

const connectionState: Map<CoilID, IConnectionState> = new Map<CoilID, IConnectionState>();
let extraConnections: ExtraConnections;

export function getCoilCommands(coil: CoilID) {
    return new CommandInterface(coil);
}

export function getConnectionState(coil: CoilID) {
    // TODO what if uninit?
    return connectionState.get(coil);
}

export function getCoils() {
    return connectionState.keys();
}

export function numCoils() {
    return connectionState.size;
}

export function initializeExtraConnections(options: AdvancedOptions, multicoil: boolean) {
    extraConnections = new ExtraConnections(options, multicoil);
}

/** A UD3 told its name and ID (when connecting, and after it was renamed) */
export function receivedCoilInfo(coil: CoilID, name: string, uid: string | undefined) {
    const session = getSessionCoil(coil);
    if (!session) {
        // The firmware updater's
        return;
    }
    const oldName = session.identified ? session.name : undefined;
    keepVolumes();
    if (identifySessionCoil(coil, name, uid)) {
        // (two coils may have changed places)
        forEachCoil(restoreVolume);
        forEachCoil((c) => ipcs.coilMisc(c).sendSync());
    }
    coilIdentified(coil, coilsWithSameData(coil).length > 0);
    if (oldName && oldName !== name) {
        console.log(`Coil ${coil} renamed from "${oldName}" to "${name}"`);
        const others = [...getCoils()].filter((c) => c !== coil).map(getCoilIdentity);
        renameCoilData(coil, oldName, others.some((other) => other?.name === oldName && !other.uid));
        const mixer = getMixer();
        mixer?.sendFullState();
        mixer?.updatePhysicalMixer();
    }
}

/** Other open coils whose saved data is the same: no unique ID and the same name, or (never seen) the same ID */
function coilsWithSameData(coil: CoilID): CoilID[] {
    const own = getCoilIdentity(coil);
    return [...getCoils()].filter((c) => {
        const other = c === coil ? undefined : getCoilIdentity(c);
        return own && other && own.uid === other.uid && (own.uid !== undefined || own.name === other.name);
    });
}

/** The volume faders of the coils outlast the mixer (SessionCoils.ts) */
function keepVolumes() {
    const mixer = getMixer();
    forEachCoil((coil) => {
        const session = getSessionCoil(coil);
        if (mixer && session) {
            session.volumePercent = mixer.getCoilVolume(coil);
        }
    });
}

function restoreVolume(coil: CoilID) {
    getMixer()?.updateVolume({coil}, {volumePercent: getSessionCoil(coil)?.volumePercent ?? 100}, false);
}

// Told once per connect
const warnedNames = new Set<string>();

/** Two coils that can't be told apart share what is saved for a later start of Teslaterm (not this session's state) */
function warnSharedData(coil: CoilID) {
    const identity = getCoilIdentity(coil);
    const connected = getConnectedCoils();
    if (identity && coilsWithSameData(coil).some((c) => connected.includes(c)) && !warnedNames.has(identity.name)) {
        warnedNames.add(identity.name);
        ipcs.misc.openGenericToast(
            'Coils not told apart',
            identity.uid ?
                `Two coils have the same UD3 ID ("${identity.name}"), so their saved song settings can't be kept apart.` :
                `Two coils named "${identity.name}" have no unique ID, so their saved song settings can't be kept apart.`,
            ToastSeverity.warning,
            'same-coil-data',
        );
    }
}

export function clearCoils() {
    keepVolumes();
    closeSessionCoils();
    warnedNames.clear();
    clearFibernetLinks();
    clearConnectSteps();
    connectionState.clear();
    ipcs.clearCoils();
    if (extraConnections) {
        extraConnections.close();
        extraConnections = undefined;
    }
    nextCoilID = 0;
    connectLocked = false;
    noCoilReported = false;
    resetAllAlarms();
    clearMidiFile();
    clearSidFile();
    resetMediaPlayer();
    previewRouter.clear();
    // Simulated coils: their simulators end with them
    stopAllSimulators();
}

export function getMixer(): MixerState | undefined {
    return extraConnections?.getMixer();
}

export function isMulticoil(): boolean | undefined {
    return extraConnections?.isMulticoil();
}

export function forEachCoilAsync<T>(apply: (coil: CoilID) => Promise<T>) {
    return Promise.all(forEachCoil(apply));
}

export function forEachCoil<T>(apply: (coil: CoilID) => T) {
    return [...getCoils()].map(apply);
}

export function setConnectionState(coil: CoilID, newState: IConnectionState) {
    const lastStatus = connectionState.has(coil) ?
        connectionState.get(coil).getConnectionStatus() :
        ConnectionStatus.IDLE;
    connectionState.set(coil, newState);
    const newStatus = newState.getConnectionStatus();
    if (newStatus !== lastStatus) {
        console.log('Update on ', coil, ':', newStatus);
        ipcs.coilMisc(coil).setConnectionState(newStatus);
        getFlightRecorder(coil).addEvent(FlightEventType.connection_state_change, [newStatus]);
        previewRouter.connectionChanged(coil);
        if (newStatus !== ConnectionStatus.CONNECTED) {
            stopTelemetryStream(coil);
            coilDisconnected(coil);
        } else {
            warnSharedData(coil);
        }
    }
}

export async function startConf(coil: CoilID) {
    const commands = getCoilCommands(coil);
    const sliderIPC = ipcs.sliders(coil);
    connectStep(coil, 'settings');
    await commands.sendCommand('\r');
    await sliderIPC.resetOntimeOnConnect();
    await commands.setBPS(sliderIPC.bps);
    await ipcs.qcw(coil).syncAllParameters();
    await commands.setBurstOntime(sliderIPC.burstOntime);
    await commands.setBurstOfftime(sliderIPC.burstOfftime);
    await getUD3Connection(coil).setSynthByFiletype(media_state.type, false);
    // A coil may be armed when Teslaterm connects (left armed, or arming itself at power-up). Teslaterm starts
    // disarmed, and VMS presets can only be uploaded to a disarmed coil
    connectStep(coil, 'disarm');
    await commands.busOff();
    setUD3State(coil, {...getUD3State(coil), busActive: false});
    await commands.resetKill();
    connectStep(coil, 'telemetry');
    await commands.startTelemetry();
    startTelemetryStream(coil);
    resumeSignalMonitor(coil);
    getMixer()?.sendVolumesTo(coil);
    // Does the coil hold the session's VMS presets?
    checkCoilVMS(coil);
    // The coil's max duty, to show the Music mode duty faders in %
    requestConfig(coil, (config) => {
        const maxDuty = config.find((option) => option.name === 'max_tr_duty');
        if (maxDuty) {
            sliderIPC.setMaxDutyPercent(Number.parseFloat(maxDuty.current));
        }
        // For simulating the coil while it is offline
        previewRouter.cacheConfig(coil, config);
        // Teslaterm's stereo placement of the coil, if its firmware has the settings
        sendStereoToUD3(coil, config);
    });
}

/**
 * The UD3 did the MIN handshake only after the connect had gone on without it, and threw away everything sent before:
 * the setup is repeated as soon as the first one is through (its commands went nowhere).
 */
export async function setUpAfterLateHandshake(coil: CoilID, connection: UD3Connection) {
    const isOurs = () => connectionState.get(coil)?.getActiveConnection() === connection;
    const until = Date.now() + 10_000;
    while (!isOurs() || connectionState.get(coil).getConnectionStatus() !== ConnectionStatus.CONNECTED) {
        if (Date.now() > until) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    try {
        await startConf(coil);
    } finally {
        connectDone(coil);
    }
}

/**
 * After a quick reconnect (the UD3 proved that it kept running in the session it had, see
 * UD3Connection.sessionResumed): what startConf does, without what the UD3 still has. Sent again is what the faders
 * and settings here may have changed while the coil was away, and the synth of the file that is loaded now.
 * Not done: switching the bus off and resetting the kill bit. The coil keeps the state it is in (its watchdog has
 * usually set the kill bit meanwhile), and its telemetry, which kept running, shows that state at once. Resetting the
 * kill bit here could start an armed coil again without anybody asking for it.
 */
export async function resumeConf(coil: CoilID) {
    const commands = getCoilCommands(coil);
    const sliderIPC = ipcs.sliders(coil);
    connectStep(coil, 'settings');
    // All queued at once (they go out in this order): waiting for the answer to each one took 15 ms per command
    await Promise.all([
        sliderIPC.resetOntimeOnConnect(),
        commands.setBPS(sliderIPC.bps),
        ipcs.qcw(coil).syncAllParameters(),
        commands.setBurstOntime(sliderIPC.burstOntime),
        commands.setBurstOfftime(sliderIPC.burstOfftime),
        // Also ends notes whose end the coil missed (the UD3 resets its MIDI and SID players when the synth is set)
        getUD3Connection(coil).setSynthByFiletype(media_state.type, false),
    ]);
    resumeTelemetryStream(coil);
    resumeSignalMonitor(coil);
    getMixer()?.sendVolumesTo(coil);
    checkCoilVMS(coil, true);
}

export async function disconnectFrom(coil: CoilID) {
    console.log(`Triggering disconnect from ${coil}`);
    setConnectionState(coil, await getConnectionState(coil).disconnectFromCoil());
}

export function getConnectedCoils(): CoilID[] {
    return [...connectionState.entries()]
        .filter(([id, state]) => state.getConnectionStatus() === ConnectionStatus.CONNECTED)
        .map(([id]) => id);
}

/**
 * No coil is connected, being connected or reconnected to (a coil that was lost is reconnected to until it is back or
 * the user disconnects it), and none is simulated on the PC while offline: a song would play for nobody
 */
export function noCoilToPlayOn(): boolean {
    for (const connection of connectionState.values()) {
        if (connection.getConnectionStatus() !== ConnectionStatus.IDLE) {
            return false;
        }
    }
    return getOfflineSimulatedCoils().length === 0;
}

// The alarm list says once that no coil is connected, until that changes
let noCoilReported = false;
const NO_COIL_NOTE_MS = 2500;

/** Says why a song stopped or doesn't start: an alarm the first time, then only a short note at the bottom */
export function reportNoCoil(wasPlaying: boolean) {
    if (noCoilReported) {
        processIPC.send(IPC_CONSTANTS_TO_RENDERER.noteFlash, {
            ms: NO_COIL_NOTE_MS, text: 'Can\'t play: no coil is connected',
        });
        return;
    }
    noCoilReported = true;
    ipcs.misc.openGenericToast(
        'No coil is connected',
        wasPlaying ? 'Playback stopped, connect a coil to play again.' : 'Connect a coil to play songs.',
        ToastSeverity.warning,
    );
}

export function updateFast() {
    for (const [coil, coilState] of connectionState.entries()) {
        setConnectionState(coil, coilState.tickFast());
    }
    if (!noCoilToPlayOn()) {
        noCoilReported = false;
    } else if (media.media_state.state === PlayerActivity.playing) {
        reportNoCoil(true);
        media.media_state.stopPlaying();
    }
}

export function updateSlow(): void {
    for (const coilState of connectionState.values()) {
        coilState.tickSlow();
    }
}

export function getUD3Connection(coil: CoilID): UD3Connection {
    const ret = getConnectionState(coil).getActiveConnection();
    if (!ret) {
        throw new Error("No connection is currently active");
    }
    return ret;
}

export function getOptionalUD3Connection(coil: CoilID): UD3Connection | undefined {
    return getConnectionState(coil).getActiveConnection();
}

export function hasUD3Connection(coil: CoilID): boolean {
    const connectionState = getConnectionState(coil);
    return connectionState && connectionState.getActiveConnection() !== undefined;
}

/**
 * Entry point of the connect screen. A single coil is connected "normally", more than one starts show (multicoil) mode
 * with central controls and the mixer. The list is remembered so the connect screen shows it again next time.
 */
// Coils are being opened or are open: another connect request (the button clicked again, Enter) is ignored until the
// coils are closed again (clearCoils). Two connections to one UD3 keep resetting each other
let connectLocked = false;

export async function connectToCoils(request: ConnectRequest) {
    if (connectLocked) {
        console.warn('Connect request ignored: coils are already being opened or are open');
        return;
    }
    if (needsMissingWSL(request.targets)) {
        // The connect screen says so before it asks for this
        ipcs.connectionUI.connectFailed('Simulated coils need WSL (Windows Subsystem for Linux), which is not installed.');
        return;
    }
    if (request.targets.some((target) => target.type === UD3ConnectionType.serial_plain)) {
        // A favourite or saved setup, connected without going through the list
        ipcs.connectionUI.connectFailed(PLAIN_SERIAL_PROBLEM);
        return;
    }
    connectLocked = true;
    try {
        await openCoils(request);
    } catch (e) {
        console.error('Opening the coils', e);
        const message = String(e?.message || e);
        if (nextCoilID === 0) {
            // Nothing was set up: the connect screen stays, it can be tried again
            connectLocked = false;
        }
        ipcs.connectionUI.connectFailed(message);
    }
}

async function openCoils(request: ConnectRequest) {
    // (can wait for the list of UD3 releases)
    await checkSimulators(request.targets.filter((target) => isSimulatorType(target.type))
        .map((target) => fixSimOptions(target.simOptions)));
    if (!connectLocked) {
        // Given up with "Back" meanwhile
        return;
    }
    resetMasterOntime();
    startupFileChanged(request.advanced?.vmsFile);
    if (request.targets.length === 0) {
        connectLocked = false;
        return;
    }
    setUIConfig({advancedOptions: request.advanced, connectionList: request.targets});
    previewRouter.engineChoiceChanged();
    const ud3Options = request.targets.map(toUD3Options);
    if (ud3Options.length === 1) {
        // The X-Touch works with a single coil too (transport, playlist, coil and track faders)
        await singleConnect({...ud3Options[0], advanced: request.advanced}, request.targets[0]);
    } else {
        await multiConnect({advanced: request.advanced, ud3Options}, request.targets);
    }
}

async function singleConnect(args: SingleConnectionOptions, target: ConnectionTarget) {
    initializeExtraConnections(args.advanced, false);
    await new Idle(args).connect(makeNewCoilID(target));
}

async function multiConnect(args: MultiConnectionOptions, targets: ConnectionTarget[]) {
    initializeExtraConnections(args.advanced, true);
    await Promise.all(args.ud3Options.map(
        async (coilArg, i) => {
            await sleep(100 * i);
            await new Idle(coilArg).connect(makeNewCoilID(targets[i]));
        },
    ));
}

let nextCoilID = 0;

function makeNewCoilID(target: ConnectionTarget): CoilID {
    const id: CoilID = nextCoilID++;
    openSessionCoil(id, target);
    ipcs.initCoilIPC(id);
    if (getSessionCoil(id).volumePercent !== undefined) {
        restoreVolume(id);
    }
    return id;
}

/**
 * The firmware updater opens coils without the main screen. Meanwhile the connect screen can't connect. False if coils
 * are open (or being opened) already
 */
export function beginUtilitySession(): boolean {
    if (connectLocked) {
        return false;
    }
    connectLocked = true;
    return true;
}

/** A coil ID for the firmware updater: telemetry and commands work as usual, the main window doesn't show it */
export function makeUtilityCoilID(): CoilID {
    const id: CoilID = nextCoilID++;
    ipcs.initCoilIPC(id, false);
    return id;
}

/** The firmware updater is done: its coils are gone, the connect screen can connect again */
export function endUtilitySession() {
    clearCoils();
}
