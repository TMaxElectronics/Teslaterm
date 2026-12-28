import {CoilID} from "../../common/constants";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER, ToastSeverity, UD3ConfigOption, UD3ConfigType} from "../../common/IPCConstantsToRenderer";
import {PlayerActivity, SynthType} from "../../common/MediaTypes";
import {undoVelocityGain} from "../../common/MidiVelocityGain";
import {PreviewSyncState, TwinMessage} from "../../common/PreviewTypes";
import {FullVMSData} from "../../common/vms/VMS";
import {loadVMSFromFile} from "../../common/vms/VMSFileIO";
import {EngineRequest, exactRelease, FixedEngine, PreviewEngineFile} from "../../common/PreviewEngines";
import {CoilVersion, versionFromFeatures} from "../../common/UpdateTypes";
import {twinFramesFor, vmsFramesFor, vmsSupportOf} from "../vms/VMSCoilSupport";
import {getConnectedCoils, getCoilCommands, getMixer, getOptionalUD3Connection} from "../connection/connection";
import {requestConfig} from "../connection/telemetry/TelemetryFrame";
import {getUD3State} from "../connection/telemetry/UD3State";
import {ipcs, MainIPC} from "../ipc/IPCProvider";
import {UD3_MAX_VOLUME} from "../media/mixer/MixerState";
import {sendMidiToRealCoil} from "../midi/MidiComms";
import {getCoilCache, getCoilSettings, getUIConfig, setCoilCache} from "../UIConfigHandler";
import {withStereoDefaults} from "../../common/Stereo";
import {fetchEngine, getStoredEngine, markEngineBroken} from "./EngineStore";
import {
    BUILT_IN_TEXT,
    describeEngineChoice,
    forgetBrokenFixedEngines,
    getFixedEngine,
    markFixedEngineBroken,
} from "./FixedEngine";
import {PreviewHooks, setPreviewHooks} from "./PreviewState";
import {playingEventTime} from "../midi/MidiPlayer";
import {media_state} from "../media/media_player";
import * as microtime from "../microtime";

/*
 * Routes what Teslaterm sends to the coils to their simulated twins on the PC (the UD3 firmware's synth code, running
 * in the renderer: js/render/preview/TwinHost.ts).
 *
 * - Preview (per coil): the twin gets everything the coil would get. The real coil gets no notes, no "tr start" and no
 *   oneshots; parameters, kill bit and the rest still go to it.
 * - Listen (per track): while any track is listened to, the twins play only the listened tracks, each on the twins of
 *   the coils it is routed to, ignoring mute and solo. The real coils are not affected.
 *
 * A twin runs the preview engine of its coil's firmware release if there is one (EngineStore.ts), else the built-in
 * one, which is current firmware. With its own engine a twin gets exactly what the coil gets; with the built-in one
 * the differences to the coil's older firmware are made up for in what it gets (twinFramesFor, undoVelocityGain,
 * TWIN_DEFAULTS_FOR_OLDER_FIRMWARE). The engine is chosen when a twin is created; a twin that is playing keeps it until
 * the song or TR stops.
 *
 * With the option "Preview engine" every twin runs the engine set there (FixedEngine.ts) as it is, also the built-in
 * one: nothing is made up for. If that engine can't be used, the twins get the built-in one with the usual adaptations.
 */

const NOTE_OFF = 0x80;
const NOTE_ON = 0x90;
const CONTROLLER = 0xB0;
const PROGRAM_CHANGE = 0xC0;
const VOLUME_CC = 7;
// Glide time (portamento time), kept per channel like the program: the panic CCs reset it to 0 in the UD3
const GLIDE_CC = 5;
// The UD3 stops every note on all channels for each of these (MidiProcessor.c)
const PANIC_CCS = [120, 121, 123];

// Notes sounding per MIDI channel
type NoteMap = Map<number, Set<number>>;

interface Twin {
    // Last MIN_ID_SYNTH command sent to the twin (undefined after "tr", like UD3Connection.clearLastSynth)
    synth?: number;
    // Running TR (only possible in preview)
    tr: boolean;
    // The engine of the coil's firmware release it runs; undefined: the built-in one
    engine?: PreviewEngineFile;
    // The engine set for everything, which it runs instead
    fixed?: FixedEngine;
    // Notes the twin is playing
    notes: NoteMap;
}

function trackNotes(notes: NoteMap, bytes: number[]) {
    const type = bytes[0] & 0xf0;
    const channel = bytes[0] & 0x0f;
    if (type === NOTE_ON && bytes[2] > 0) {
        if (!notes.has(channel)) {
            notes.set(channel, new Set());
        }
        notes.get(channel).add(bytes[1]);
    } else if (type === NOTE_OFF || type === NOTE_ON) {
        notes.get(channel)?.delete(bytes[1]);
    } else if (type === CONTROLLER && PANIC_CCS.includes(bytes[1])) {
        notes.clear();
    }
}

/** Note-off messages for every sounding note (of the channels the filter accepts); removes them from the map */
function takeNoteOffs(notes: NoteMap, accept: (channel: number) => boolean = () => true): number[][] {
    const result: number[][] = [];
    for (const [channel, set] of notes) {
        if (accept(channel)) {
            set.forEach((note) => result.push([NOTE_OFF | channel, note, 0]));
            notes.delete(channel);
        }
    }
    return result;
}

/** Which engine a twin runs and how it is used, to notice that it should be another */
function engineKey(twin: Pick<Twin, 'engine' | 'fixed'>) {
    return twin.fixed ? `fixed ${twin.fixed.file} ${twin.fixed.stamp}` : twin.engine?.file;
}

/** The built-in engine plays for a coil: what the coil's firmware does differently is made up for */
function adaptsToCoil(twin: Twin | undefined) {
    return !twin?.engine && !twin?.fixed;
}

/** As in "Plays on the PC with ..." */
function engineText(twin: Twin) {
    return twin.fixed?.text ?? (twin.engine ? `the UD3 ${twin.engine.version} engine` : BUILT_IN_TEXT);
}

// After a stop the twins get another engine only this much later, so the end of the last notes is heard
const SWITCH_AFTER_STOP_MS = 1500;

// What a twin is set to for settings its coil's firmware doesn't have (see sendMissingDefaults).
// min_music_pw: shortest pulse of a sounding note in µs, 0 = off (firmware without it never widens a pulse)
// midi_volumescale: volume of all MIDI notes in %, 100 = no boost (as firmware without it plays)
const TWIN_DEFAULTS_FOR_OLDER_FIRMWARE: Array<[string, string]> = [
    ['min_music_pw', '0'],
    ['midi_volumescale', '100'],
];

class PreviewRouter implements PreviewHooks {
    private readonly previewCoils = new Set<CoilID>();
    private readonly listen = new Set<number>();
    private readonly twins = new Map<CoilID, Twin>();
    // Notes each real coil is playing (sent before it went into preview)
    private readonly realNotes = new Map<CoilID, NoteMap>();
    // Last program per channel in the MIDI stream, for twins created mid-song
    private readonly programs = new Map<number, number>();
    // Last glide time (CC 5) per channel in the MIDI stream, for the same (a panic resets it in the UD3: removed then)
    private readonly glides = new Map<number, number>();
    private vms?: {name: string, programs: FullVMSData};
    // Range scales in the VMS frames a twin got last (the twin gets the bytes its coil's firmware gets)
    private twinRangeScale = new Map<CoilID, boolean>();
    // The same for the burst length (a twin of a coil without it gets a map without burst writes)
    private twinBurst = new Map<CoilID, boolean>();
    // The release each coil ran exactly when it was last connected, for twins of offline coils. Not by UD3 name: several
    // coils can have the same (default) name and different firmware
    private readonly releases = new Map<CoilID, EngineRequest | undefined>();
    private processIPC: MainIPC;
    // The option "Preview engine" the twins follow (JSON), and the problem with it that was already told
    private engineChoice?: string;
    private toldProblem?: string;
    private switchTimer?: ReturnType<typeof setTimeout>;
    // Simulated coils (docs 01): offline coils emulated from the settings cached at their last connect. They stay
    // simulated when the real coil connects again, until the user switches to it.
    private readonly simulatedCoils = new Set<CoilID>();
    // UD3 name per coil (the cache key), remembered while connected
    private readonly coilNames = new Map<CoilID, string>();
    // Coils whose kill bit Teslaterm set ("kill set" sent, no "kill reset" since)
    private readonly killedCoils = new Set<CoilID>();

    public init(processIPC: MainIPC) {
        this.processIPC = processIPC;
        // The presets come from the session (main/vms/SessionVMS.ts), which the coils are assumed to hold
        const channels = IPC_CONSTANTS_TO_MAIN.preview;
        processIPC.on(channels.setCoil, ([coil, on]) => this.setCoilPreview(coil, on));
        processIPC.on(channels.setListen, ([channel, on]) => this.setListen(channel, on));
        processIPC.on(channels.setSimulated, ([coil, on]) => this.setSimulated(coil, on));
        processIPC.on(channels.allBackToCoils, () => [...this.previewCoils].forEach((c) => this.setCoilPreview(c, false)));
        processIPC.on(channels.engineFailed, ({coil, file, reason}) => this.engineFailed(coil, file, reason));
        processIPC.on(channels.editorStarts, () => this.tellEngineProblem());
        processIPC.on(channels.describeEngine, (choice) =>
            processIPC.send(IPC_CONSTANTS_TO_RENDERER.preview.engineInfo, describeEngineChoice(choice)));
        processIPC.on(IPC_CONSTANTS_TO_MAIN.requestFullSync, () => this.syncState());
        setPreviewHooks(this);
    }

    // ===== Hooks =====

    public isInPreview(coil: CoilID) {
        return this.playsOnPc(coil);
    }

    public isSimulated(coil: CoilID) {
        return this.simulatedCoils.has(coil);
    }

    /** Preview and simulated coils play on the PC; the real coil gets no notes, TR or SID */
    private playsOnPc(coil: CoilID) {
        return this.previewCoils.has(coil) || this.simulatedCoils.has(coil);
    }

    public routeMidi(coil: CoilID, data: ArrayLike<number>): boolean {
        const bytes = Array.from(data);
        if (bytes.length === 0 || bytes[0] < 0x80) {
            return true;
        }
        if ((bytes[0] & 0xf0) === PROGRAM_CHANGE && bytes.length > 1) {
            this.programs.set(bytes[0] & 0x0f, bytes[1]);
        } else if ((bytes[0] & 0xf0) === CONTROLLER && bytes[1] === GLIDE_CC && bytes.length > 2) {
            this.glides.set(bytes[0] & 0x0f, bytes[2]);
        } else if ((bytes[0] & 0xf0) === CONTROLLER && PANIC_CCS.includes(bytes[1])) {
            // The UD3 resets the controllers of all channels on any of them (MidiProcessor_resetMidi)
            this.glides.clear();
        }
        const twin = this.twins.get(coil);
        if (twin && this.twinAccepts(coil, bytes)) {
            this.sendMidiToTwin(coil, twin, bytes);
        }
        if (this.playsOnPc(coil)) {
            return false;
        }
        if (!this.realNotes.has(coil)) {
            this.realNotes.set(coil, new Map());
        }
        trackNotes(this.realNotes.get(coil), bytes);
        return true;
    }

    public routeSidFrame(coil: CoilID, registers: ArrayLike<number>, time: number): boolean {
        const twin = this.twins.get(coil);
        if (!twin || !this.playsOnPc(coil)) {
            return true;
        }
        this.switchTwinSynth(coil, twin, SynthType.SID);
        // SID times are process.hrtime microseconds; the twins need wall clock time (Date.now() based)
        this.send({coil, registers: Array.from(registers), time: microtime.toWallClock(time), type: 'sid'});
        return false;
    }

    /**
     * The SID output was flushed (pause, stop, seek, a new song): the twin has frames for up to half a second ahead,
     * which it must not play any more
     */
    public routeSidFlush(coil: CoilID) {
        if (this.twins.has(coil)) {
            this.send({coil, type: 'sidFlush'});
        }
    }

    /** The coil's stereo position changed (Settings tab): its twin moves in the PC's stereo output */
    public stereoChanged(coil: CoilID) {
        this.sendStereo(coil);
    }

    private sendStereo(coil: CoilID) {
        if (!this.twins.has(coil)) {
            return;
        }
        const name = getOptionalUD3Connection(coil)?.getUDName() || this.coilNames.get(coil);
        const position = withStereoDefaults(name ? getCoilSettings(name).stereo : undefined).position;
        this.send({coil, position, type: 'stereo'});
    }

    public offlineSimulatedCoils(): CoilID[] {
        const connected = getConnectedCoils();
        return [...this.simulatedCoils].filter((coil) => !connected.includes(coil));
    }

    public routeSidPayload(coil: CoilID, payload: ArrayLike<number>) {
        if (this.twins.has(coil)) {
            this.send({bytes: Array.from(payload), coil, type: 'sidPayload'});
        }
    }

    private switchTwinSynth(coil: CoilID, twin: Twin, synth: SynthType) {
        if (twin.synth !== synth) {
            twin.synth = synth;
            this.send({coil, command: synth, type: 'synth'});
        }
    }

    public routeCommand(coil: CoilID, command: string): string {
        // The kill bit as Teslaterm set it (the status flag from the UD3 is set for any fault, see sendRuntimeParameters)
        for (const line of command.split('\r')) {
            const words = line.trim().split(/\s+/);
            if (words[0] === 'kill' && words[1] === 'set') {
                this.killedCoils.add(coil);
            } else if (words[0] === 'kill' && words[1] === 'reset') {
                this.killedCoils.delete(coil);
            }
        }
        const twin = this.twins.get(coil);
        if (!twin) {
            return command;
        }
        const preview = this.playsOnPc(coil);
        const toCoil: string[] = [];
        for (const line of command.split('\r')) {
            const words = line.trim().split(/\s+/);
            switch (words[0]) {
                case 'set':
                case 'kill':
                    this.sendCommandToTwin(coil, line);
                    toCoil.push(line);
                    break;
                case 'tr':
                    if (preview) {
                        this.sendCommandToTwin(coil, line);
                        twin.tr = words[1] === 'start';
                        twin.synth = undefined;
                        if (!twin.tr) {
                            this.refreshEnginesSoon();
                        }
                        // The real coil may stop TR, never start it
                        if (words[1] !== 'start') {
                            toCoil.push(line);
                        }
                        this.syncState();
                    } else {
                        toCoil.push(line);
                    }
                    break;
                case 'oneshot':
                    if (preview) {
                        this.sendCommandToTwin(coil, line);
                    } else {
                        toCoil.push(line);
                    }
                    break;
                default:
                    toCoil.push(line);
            }
        }
        const result = toCoil.join('\r');
        return result.trim() === '' && command.trim() !== '' ? '' : result;
    }

    public volumesChanged() {
        if (this.listen.size > 0) {
            for (const coil of this.twins.keys()) {
                this.stopFilteredNotes(coil);
                this.sendListenVolumes(coil);
            }
        }
    }

    // ===== Actions =====

    public setVMS(name: string, programs: FullVMSData) {
        this.vms = {name, programs};
        for (const coil of this.twins.keys()) {
            this.sendVMS(coil);
        }
        this.syncState();
    }

    /** A twin made before its coil connected (or with other firmware) gets the presets as this coil reads them */
    private refreshTwinVMS(coil: CoilID) {
        const support = vmsSupportOf(coil, this.coilNames.get(coil));
        if (this.twins.has(coil) && !this.twins.get(coil).fixed && (this.twinRangeScale.get(coil) !== support.rangeScale ||
            this.twinBurst.get(coil) !== support.burst)) {
            this.sendVMS(coil);
        }
    }

    /** The presets to a twin, in the format of its coil's firmware (with or without range scales) or fixed engine */
    private sendVMS(coil: CoilID) {
        if (!this.vms) {
            return;
        }
        const support = vmsSupportOf(coil, this.coilNames.get(coil));
        this.twinRangeScale.set(coil, support.rangeScale);
        this.twinBurst.set(coil, support.burst);
        const twin = this.twins.get(coil);
        const frames = adaptsToCoil(twin) ? twinFramesFor(this.vms.programs, support) :
            vmsFramesFor(this.vms.programs, twin.fixed?.vms ?? support);
        this.send({coil, frames: frames.map((frame) => Array.from(frame)), type: 'vms'});
    }

    public setCoilPreview(coil: CoilID, on: boolean) {
        if (on === this.previewCoils.has(coil) || (on && !getConnectedCoils().includes(coil))) {
            return;
        }
        if (on) {
            const trWasRunning = getUD3State(coil).transientActive;
            this.previewCoils.add(coil);
            this.ensureTwin(coil);
            // The real coil stops what it was playing
            for (const message of takeNoteOffs(this.realNotes.get(coil) || new Map())) {
                sendMidiToRealCoil(coil, message).catch((e) => console.error('Stopping notes for the preview', e));
            }
            if (trWasRunning) {
                // "tr stop" reaches the real coil (and the twin); then the twin continues the TR
                getCoilCommands(coil).setTransientEnabled(false)
                    .then(() => {
                        const twin = this.twins.get(coil);
                        if (twin && this.previewCoils.has(coil)) {
                            this.sendCommandToTwin(coil, 'tr start');
                            twin.tr = true;
                            twin.synth = undefined;
                            this.syncState();
                        }
                    })
                    .catch((e) => console.error('Moving TR to the preview', e));
            }
        } else {
            this.previewCoils.delete(coil);
            const twin = this.twins.get(coil);
            if (twin) {
                takeNoteOffs(twin.notes).forEach((m) => this.send({bytes: m, coil, type: 'midi'}));
                if (twin.tr) {
                    // TR doesn't move to the real coil by itself: start it again to fire
                    this.sendCommandToTwin(coil, 'tr stop');
                    twin.tr = false;
                }
            }
            // The real coil missed the program changes and volumes while it was in preview
            for (const [channel, program] of this.programs) {
                sendMidiToRealCoil(coil, [PROGRAM_CHANGE | channel, program])
                    .catch((e) => console.error('Restoring programs after the preview', e));
            }
            for (const [channel, glide] of this.glides) {
                sendMidiToRealCoil(coil, [CONTROLLER | channel, GLIDE_CC, glide])
                    .catch((e) => console.error('Restoring glide times after the preview', e));
            }
            getMixer()?.sendVolumesTo(coil);
            this.updateTwins();
        }
        this.syncState();
    }

    public setListen(channel: number, on: boolean) {
        if (on === this.listen.has(channel)) {
            return;
        }
        const wasListening = this.listen.size > 0;
        if (on) {
            this.listen.add(channel);
        } else {
            this.listen.delete(channel);
        }
        this.updateTwins();
        for (const coil of this.twins.keys()) {
            this.stopFilteredNotes(coil);
            if (this.listen.size > 0) {
                this.sendListenVolumes(coil);
            } else if (wasListening) {
                this.sendCoilVolumes(coil);
            }
        }
        this.syncState();
    }

    /** Connection state of a coil changed */
    public connectionChanged(coil: CoilID) {
        if (!getConnectedCoils().includes(coil)) {
            this.previewCoils.delete(coil);
            this.realNotes.delete(coil);
        } else {
            const name = getOptionalUD3Connection(coil)?.getUDName();
            if (name) {
                this.coilNames.set(coil, name);
            }
        }
        this.updateTwins();
        this.refreshTwinVMS(coil);
        this.refreshEngine(coil);
        this.syncState();
    }

    /** The coil's configuration was read at connect: cache it for simulating the coil while it is offline */
    public cacheConfig(coil: CoilID, config: UD3ConfigOption[]) {
        const name = getOptionalUD3Connection(coil)?.getUDName() || this.coilNames.get(coil);
        if (!name) {
            return;
        }
        this.coilNames.set(coil, name);
        // The UD3's features are known by now
        this.releases.set(coil, exactRelease(this.reportedVersion(coil)));
        this.refreshTwinVMS(coil);
        this.refreshEngine(coil);
        setCoilCache(name, {
            config: config
                .filter((o) => o.type !== UD3ConfigType.TYPE_STRING && !/\s/.test(o.current))
                .map((o) => [o.name, o.current]),
            savedAt: new Date().toISOString(),
        });
        this.syncState();
    }

    /** Simulate an offline coil from its cached settings (or switch back to the real coil) */
    public setSimulated(coil: CoilID, on: boolean) {
        if (on === this.simulatedCoils.has(coil)) {
            return;
        }
        if (on) {
            if (!this.cacheFor(coil)) {
                return;
            }
            this.simulatedCoils.add(coil);
            this.ensureTwin(coil);
        } else {
            this.simulatedCoils.delete(coil);
            const twin = this.twins.get(coil);
            if (twin) {
                takeNoteOffs(twin.notes).forEach((m) => this.send({bytes: m, coil, type: 'midi'}));
            }
            if (getConnectedCoils().includes(coil)) {
                // The real coil takes over: it gets the current programs and volumes; it comes up disarmed
                for (const [channel, program] of this.programs) {
                    sendMidiToRealCoil(coil, [PROGRAM_CHANGE | channel, program])
                        .catch((e) => console.error('Restoring programs after simulating', e));
                }
                for (const [channel, glide] of this.glides) {
                    sendMidiToRealCoil(coil, [CONTROLLER | channel, GLIDE_CC, glide])
                        .catch((e) => console.error('Restoring glide times after simulating', e));
                }
                getMixer()?.sendVolumesTo(coil);
            }
            this.updateTwins();
        }
        this.syncState();
    }

    private cacheFor(coil: CoilID) {
        const name = this.coilNames.get(coil);
        return name ? getCoilCache(name) : undefined;
    }

    public clear() {
        this.previewCoils.clear();
        this.simulatedCoils.clear();
        this.coilNames.clear();
        this.releases.clear();
        this.listen.clear();
        this.realNotes.clear();
        this.programs.clear();
        this.glides.clear();
        this.updateTwins();
        this.syncState();
    }

    /** A new song: programs and listened tracks belong to the old one */
    public songChanged() {
        this.programs.clear();
        this.glides.clear();
        if (this.listen.size > 0) {
            this.listen.clear();
            this.updateTwins();
            this.twins.forEach((_, coil) => this.sendCoilVolumes(coil));
            this.syncState();
        }
        this.refreshEngines();
    }

    public songStopped() {
        this.refreshEnginesSoon();
    }

    /** The option "Preview engine" may have been changed */
    public engineChoiceChanged() {
        const choice = JSON.stringify(getUIConfig().syncedConfig.advancedOptions.previewEngine);
        if (choice === this.engineChoice) {
            return;
        }
        this.engineChoice = choice;
        this.toldProblem = undefined;
        forgetBrokenFixedEngines();
        if (getConnectedCoils().length > 0) {
            // (At the start the note comes with the first coil that plays on the PC)
            this.tellEngineProblem();
        }
        this.refreshEngines();
        // Automatic again: the engines of coils without a twin are fetched too
        getConnectedCoils().filter((coil) => !this.twins.has(coil)).forEach((coil) => this.refreshEngine(coil));
        this.syncState();
    }

    private refreshEngines() {
        [...this.twins.keys()].forEach((coil) => this.refreshEngine(coil));
    }

    private refreshEnginesSoon() {
        clearTimeout(this.switchTimer);
        this.switchTimer = setTimeout(() => this.refreshEngines(), SWITCH_AFTER_STOP_MS);
    }

    // ===== Twins =====

    private needsTwin(coil: CoilID) {
        return this.playsOnPc(coil) || this.listen.size > 0;
    }

    private updateTwins() {
        // Connected coils and simulated ones (which may be offline)
        const candidates = [...new Set([...getConnectedCoils(), ...this.simulatedCoils])];
        for (const coil of [...this.twins.keys()]) {
            if (!candidates.includes(coil) || !this.needsTwin(coil)) {
                this.twins.delete(coil);
                this.twinRangeScale.delete(coil);
                this.twinBurst.delete(coil);
                this.send({coil, type: 'destroy'});
            }
        }
        for (const coil of candidates) {
            if (this.needsTwin(coil)) {
                this.ensureTwin(coil);
            }
        }
    }

    /** What the coil reports about its firmware now; empty while it connects and with firmware from before versions */
    private reportedVersion(coil: CoilID): CoilVersion {
        const connection = getOptionalUD3Connection(coil);
        return connection ? versionFromFeatures((feature) => connection.getFeatureValue(feature)) : {};
    }

    /** The engine the coil's twin should run now; neither: the built-in one, adapted to the coil */
    private wantedEngine(coil: CoilID): Pick<Twin, 'engine' | 'fixed'> {
        const {engine: fixed, problem} = getFixedEngine();
        return fixed ? {fixed} : problem ? {} : {engine: getStoredEngine(this.wantedRelease(coil))};
    }

    /** The engine set for everything can't be used: says so once */
    private tellEngineProblem() {
        const {problem} = getFixedEngine();
        if (problem && problem !== this.toldProblem) {
            this.toldProblem = problem;
            ipcs.misc.openGenericToast('Preview engine', `${problem}: the built-in engine plays instead.`,
                ToastSeverity.warning, 'preview-engine');
        }
    }

    /** The firmware release whose engine the coil's twin should run; undefined: the built-in one */
    private wantedRelease(coil: CoilID): EngineRequest | undefined {
        // A connected coil that reports no version has firmware from before versions: the built-in engine
        return getConnectedCoils().includes(coil) ? exactRelease(this.reportedVersion(coil)) : this.releases.get(coil);
    }

    /**
     * Gets the engine for the coil's firmware in the background, so it is there when the coil is previewed, and gives
     * it to a twin that runs another one, unless that is playing
     */
    private refreshEngine(coil: CoilID) {
        const wanted = getUIConfig().syncedConfig.advancedOptions.previewEngine ? undefined : this.wantedRelease(coil);
        const useIt = () => {
            const twin = this.twins.get(coil);
            const idle = twin && twin.notes.size === 0 && !twin.tr && media_state.state !== PlayerActivity.playing;
            if (idle && engineKey(this.wantedEngine(coil)) !== engineKey(twin)) {
                this.restartTwin(coil);
            }
        };
        useIt();
        if (wanted) {
            fetchEngine(wanted).then((fetched) => fetched && useIt())
                .catch((e) => console.error('Getting a preview engine', e));
        }
    }

    /** The renderer could not use the engine a twin was given: the built-in one takes over */
    private engineFailed(coil: CoilID | undefined, file: string, reason: string) {
        console.warn(`Preview engine ${file} does not work (${reason}): using the built-in one`);
        const twin = this.twins.get(coil);
        if (getFixedEngine().engine?.file === file) {
            markFixedEngineBroken(file);
            this.tellEngineProblem();
        } else if (twin && !twin.fixed) {
            markEngineBroken(file);
        }
        if (twin && (twin.fixed ?? twin.engine)?.file === file) {
            this.restartTwin(coil);
        }
        this.syncState();
    }

    /** The window was loaded again: the engines ran in it, so every twin starts anew */
    public windowLoaded() {
        [...this.twins.keys()].forEach((coil) => this.restartTwin(coil));
    }

    private restartTwin(coil: CoilID) {
        const tr = this.twins.get(coil)?.tr;
        this.twins.delete(coil);
        this.send({coil, type: 'destroy'});
        this.ensureTwin(coil);
        if (tr) {
            this.sendCommandToTwin(coil, 'tr start');
            const twin = this.twins.get(coil);
            twin.tr = true;
            twin.synth = undefined;
        }
        this.syncState();
    }

    private ensureTwin(coil: CoilID) {
        if (this.twins.has(coil)) {
            return;
        }
        const twin: Twin = {...this.wantedEngine(coil), notes: new Map(), tr: false};
        this.twins.set(coil, twin);
        console.log(`Preview of coil ${coil}: ${engineText(twin)}${twin.fixed ? ' (set for all coils)' : ''}`);
        this.tellEngineProblem();
        this.send({coil, file: (twin.fixed ?? twin.engine)?.file, type: 'create'});
        this.sendVMS(coil);
        this.sendRuntimeParameters(coil);
        this.sendStereo(coil);
        for (const [channel, program] of this.programs) {
            this.sendMidiToTwin(coil, twin, [PROGRAM_CHANGE | channel, program]);
        }
        for (const [channel, glide] of this.glides) {
            this.sendMidiToTwin(coil, twin, [CONTROLLER | channel, GLIDE_CC, glide]);
        }
        if (this.listen.size > 0) {
            this.sendListenVolumes(coil);
        } else {
            this.sendCoilVolumes(coil);
        }
        // A simulated coil uses the settings cached at its last connect
        const cached = this.simulatedCoils.has(coil) ? this.cacheFor(coil) : undefined;
        if (cached) {
            cached.config.forEach(([name, value]) => this.sendCommandToTwin(coil, `set ${name} ${value}`));
            this.sendMissingDefaults(coil, cached.config.map(([name]) => name));
            this.sendRuntimeParameters(coil);
            return;
        }
        // The coil's own configuration (current limits, max ontime and duty, ...), then the runtime values again in
        // case a config callback changed them
        requestConfig(coil, (config) => {
            if (this.twins.get(coil) !== twin) {
                return;
            }
            for (const option of config) {
                if (option.type !== UD3ConfigType.TYPE_STRING && !/\s/.test(option.current)) {
                    this.sendCommandToTwin(coil, `set ${option.name} ${option.current}`);
                }
            }
            this.sendMissingDefaults(coil, config.map((option) => option.name));
            this.sendRuntimeParameters(coil);
        });
    }

    /**
     * Settings the PC synth knows but this coil's firmware doesn't have yet: the twin gets the value that makes it
     * behave like that firmware. (All settings the coil does have reach the twin with its configuration, among them
     * max_tr_pw, max_tr_duty and min_music_pw; later changes follow as the `set` commands Teslaterm sends the coil.)
     */
    private sendMissingDefaults(coil: CoilID, known: string[]) {
        if (!adaptsToCoil(this.twins.get(coil))) {
            return;
        }
        for (const [name, value] of TWIN_DEFAULTS_FOR_OLDER_FIRMWARE) {
            if (!known.includes(name)) {
                this.sendCommandToTwin(coil, `set ${name} ${value}`);
            }
        }
    }

    /** The values Teslaterm sets on the coil at runtime (sliders, volume, kill bit) */
    private sendRuntimeParameters(coil: CoilID) {
        const sliders = ipcs.sliders(coil);
        const volume = (getMixer()?.getCoilVolumeMultiplier(coil) ?? 1) * UD3_MAX_VOLUME;
        this.sendCommandToTwin(coil, `set pw ${sliders.ontime.toFixed(0)}`);
        this.sendCommandToTwin(coil, `set pwd ${Math.floor(1e6 / Math.max(1, sliders.bps)).toFixed(0)}`);
        this.sendCommandToTwin(coil, `set bon ${sliders.burstOntime.toFixed(0)}`);
        this.sendCommandToTwin(coil, `set boff ${sliders.burstOfftime.toFixed(0)}`);
        this.sendCommandToTwin(coil, `set vol ${volume.toFixed(0)}`);
        // Only a kill bit Teslaterm set: the UD3's status flag is also set for other faults (firmware to-do list), and a
        // coil with such a fault may still play. Mirroring that flag left a new twin silent (pw 0) until the ontime
        // fader was moved.
        if (this.killedCoils.has(coil) && !this.simulatedCoils.has(coil)) {
            // Also sets pw to 0, like on the real coil
            this.sendCommandToTwin(coil, 'kill set');
        }
    }

    /** Channel volumes the coil itself gets (mixer volume incl. mute, solo and routing) */
    private sendCoilVolumes(coil: CoilID) {
        const mixer = getMixer();
        const twin = this.twins.get(coil);
        if (!mixer || !twin) {
            return;
        }
        for (const channel of mixer.getChannels()) {
            const value = Math.round(mixer.getVolumeMultiplier(coil, channel) * 127);
            this.sendMidiToTwin(coil, twin, [CONTROLLER | channel, VOLUME_CC, value]);
        }
    }

    /** Listening ignores mute and solo, but keeps the track and coil volumes */
    private sendListenVolumes(coil: CoilID) {
        const mixer = getMixer();
        const twin = this.twins.get(coil);
        if (!mixer || !twin) {
            return;
        }
        for (const channel of this.listen) {
            const value = Math.round(mixer.getListenVolume(coil, channel) * 127);
            this.sendMidiToTwin(coil, twin, [CONTROLLER | channel, VOLUME_CC, value]);
        }
    }

    private twinAccepts(coil: CoilID, bytes: number[]) {
        const type = bytes[0] & 0xf0;
        if (bytes[0] >= 0xf0) {
            return false;
        } else if (this.listen.size === 0) {
            // Coils in preview and simulated ones (simulated twins got no MIDI before: they stayed silent)
            return this.playsOnPc(coil);
        } else if (type === PROGRAM_CHANGE || (type === CONTROLLER && bytes[1] === GLIDE_CC)) {
            // Channel state that a track listened to later needs too
            return true;
        } else if (type === CONTROLLER && PANIC_CCS.includes(bytes[1])) {
            return true;
        } else if (type === CONTROLLER && bytes[1] === VOLUME_CC) {
            // The listen volume replaces the coil's (which includes mute and solo)
            return false;
        }
        return this.playsChannel(coil, bytes[0] & 0x0f);
    }

    private playsChannel(coil: CoilID, channel: number) {
        if (this.listen.size === 0) {
            return this.previewCoils.has(coil);
        }
        return this.listen.has(channel) && (getMixer()?.isRoutedTo(coil, channel) ?? false);
    }

    /** Releases the twin's notes on channels it doesn't play any more */
    private stopFilteredNotes(coil: CoilID) {
        const twin = this.twins.get(coil);
        if (twin) {
            takeNoteOffs(twin.notes, (channel) => !this.playsChannel(coil, channel))
                .forEach((m) => this.send({bytes: m, coil, type: 'midi'}));
        }
    }

    private sendMidiToTwin(coil: CoilID, twin: Twin, bytes: number[]) {
        // Like Connected.sendMIDI: the synth is switched to MIDI whenever MIDI is sent
        this.switchTwinSynth(coil, twin, SynthType.MIDI);
        trackNotes(twin.notes, bytes);
        // The built-in engine always has the velocity gain: undone for a coil whose firmware doesn't have it
        if (adaptsToCoil(twin) && (bytes[0] & 0xf0) === NOTE_ON && bytes[2] > 0 &&
            !vmsSupportOf(coil, this.coilNames.get(coil)).velocityGain) {
            bytes = [bytes[0], bytes[1], undoVelocityGain(bytes[2])];
        }
        // The time the message belongs to: song events keep their exact timing, anything else is "now". Live mode:
        // played at once (the fixed delay that keeps a song's notes evenly spaced would only add latency)
        const at = media_state.live ? undefined : playingEventTime() ?? Date.now();
        this.send({at, bytes, coil, type: 'midi'});
    }

    private sendCommandToTwin(coil: CoilID, line: string) {
        if (this.twins.has(coil) && line.trim() !== '') {
            this.send({coil, line: line.trim(), type: 'command'});
        }
    }

    private send(message: TwinMessage) {
        this.processIPC?.send(IPC_CONSTANTS_TO_RENDERER.preview.twin, message);
    }

    private syncState() {
        const cached: {[coil: number]: string} = {};
        for (const [coil, name] of this.coilNames) {
            const entry = getCoilCache(name);
            if (entry) {
                cached[coil] = entry.savedAt;
            }
        }
        const state: PreviewSyncState = {
            cached,
            coils: [...this.previewCoils],
            engines: Object.fromEntries([...this.twins].map(([coil, twin]) => [coil, engineText(twin)])),
            fixedEngine: getFixedEngine().engine,
            simulated: [...this.simulatedCoils],
            listen: [...this.listen],
            trCoils: [...this.twins.entries()].filter(([c, t]) => t.tr && this.previewCoils.has(c)).map(([c]) => c),
            vmsName: this.vms?.name,
        };
        this.processIPC?.send(IPC_CONSTANTS_TO_RENDERER.preview.state, state);
    }
}

export const previewRouter = new PreviewRouter();
