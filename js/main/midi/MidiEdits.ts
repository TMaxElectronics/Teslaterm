import {dialog} from "electron";
import * as path from "path";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER, ToastSeverity} from "../../common/IPCConstantsToRenderer";
import {MediaFileType} from "../../common/MediaTypes";
import {drumPresetIndex} from "../../common/DrumPreset";
import {MidiEditRequest, MidiEditState} from "../../common/MidiEditTypes";
import {ipcs, MainIPC} from "../ipc/IPCProvider";
import {mainWindow} from "../main_electron";
import {isShowMode, refusedInShowMode} from "../ShowMode";
import {armedPanChannels, setPanRecordArmed, takeFinishedPanStretches} from "./PanRecorder";
import {media_state} from "../media/media_player";
import {getDefaultVolumes, getUIConfig, setSongSustainOff} from "../UIConfigHandler";
import {getMixer} from "../connection/connection";
import {buildControllerMessage} from "./MidiMessages";
import {adoptEditedMidiFile, playMidiEvent, playMidiMessage, sendGlide} from "./MidiComms";
import {SendThrottle} from "../SendThrottle";
import {channelVolumes, firstNoteTicks, isTrackStart} from "./SongStart";
import {GLIDE_CC, PAN_CC, VOLUME_CC} from "../../common/ControllerNames";
import {
    canRedoMidiEdit,
    canUndoMidiEdit,
    currentMidiFile,
    currentSongForSaving,
    currentTempoMap,
    filePanAt,
    getUnsavedMidiSettings,
    redoMidiEdit,
    replaceCurrentMidiData,
    setCurrentMidiSource,
    undoMidiEdit,
    writeMidiSettings,
} from "./midi_file";
import {
    deleteChannel,
    laterChanges,
    laterProgramChanges,
    splitChannel,
    limitVoices,
    removeChanges,
    removeProgramChanges,
    controllerValueAt,
    replaceCcRange,
    replacePanRange,
    setGlideAt,
    setAllPrograms,
    setConstantCc,
    setProgramChangeAt,
    simplifyChords,
    transposeChannel,
} from "./MidiTrackEdits";

/*
 * The track tools of the Music tab (right-click on a track): edits of the notes and program changes go into the
 * loaded file's data (undo / redo, saved with Save / Save as, asked about like the song settings); "sustain off" is a
 * song setting. Edits also while the song plays or is paused: the player goes on with the edited data at the same
 * position (adoptEdits, MidiPlayer.replaceData). Show mode refuses them.
 */

const SUSTAIN_CC = 64;
const STATE_CHECK_MS = 1000;
const PAN_WRITE_CHECK_MS = 300;

let processIPC: MainIPC;
let sentState = '';

function toast(message: string, level = ToastSeverity.info) {
    ipcs.misc.openGenericToast('Track tools', message, level);
}

export function editState(): MidiEditState {
    const available = media_state.type === MediaFileType.midi && currentMidiFile !== undefined;
    return {
        available,
        canRedo: available && canRedoMidiEdit(),
        canUndo: available && canUndoMidiEdit(),
        panRecord: available ? armedPanChannels() : [],
        sustainOff: available ? getDefaultVolumes(media_state.settingsKey).sustainOff || [] : [],
        unsaved: available && getUnsavedMidiSettings() !== undefined,
    };
}

export function sendEditState() {
    const state = editState();
    const json = JSON.stringify(state);
    if (json !== sentState) {
        sentState = json;
        processIPC?.send(IPC_CONSTANTS_TO_RENDERER.midiEditState, state);
    }
}

/** Sustain pedal of a channel ignored (song setting)? Checked for every CC 64 on its way to the coils */
export function isSustainOff(channel: number) {
    return getDefaultVolumes(media_state.settingsKey).sustainOff?.includes(channel) ?? false;
}

// Edits with the same merge key (dragging the glide fader over one glide change) within this time are one undo step
const EDIT_MERGE_MS = 2000;
let lastMerge: {key: string, at: number} | undefined;

// The file was edited and the player doesn't have the edited data yet (adoptEdits)
let editPending = false;
// Edits in quick succession (Ctrl+Z held, a fader dragged) reach the player together, at most this much later
const ADOPT_DELAY_MS = 40;
let adoptTimer: NodeJS.Timeout | undefined;

/**
 * The player (playing or paused) goes on with the edited file. Called once the edit and what goes with it outside the
 * file (a moved track's preset, a knob that undo sets back) are done, so the changed tracks start with their settings.
 */
function adoptEdits() {
    if (!editPending || adoptTimer !== undefined) {
        return;
    }
    adoptTimer = setTimeout(() => {
        adoptTimer = undefined;
        if (editPending) {
            editPending = false;
            adoptEditedMidiFile();
        }
    }, ADOPT_DELAY_MS);
}

/**
 * An edit of the notes / program changes on a copy of the data (also while the song plays or is paused: adoptEdits).
 * Edits with the same `mergeKey` shortly after each other (a fader being dragged) are one undo step. False if nothing
 * was edited.
 */
function editData(edit: (data: typeof currentMidiFile) => string | undefined, mergeKey?: string) {
    if (!currentMidiFile || media_state.type !== MediaFileType.midi) {
        return false;
    }
    const merge = mergeKey !== undefined && lastMerge?.key === mergeKey && Date.now() - lastMerge.at < EDIT_MERGE_MS &&
        canUndoMidiEdit();
    const copy = structuredClone(currentMidiFile);
    const message = edit(copy);
    replaceCurrentMidiData(copy, !merge);
    editPending = true;
    lastMerge = mergeKey !== undefined ? {at: Date.now(), key: mergeKey} : undefined;
    if (message) {
        toast(message);
    }
    return true;
}

// How long the note about a track with several program changes stays (it is longer than the usual short messages)
const PROGRAM_NOTE_MS = 9000;
// Tracks (song and channel) the note was shown for in this session
const programNoteShown = new Set<string>();

function songTime(ms: number) {
    const seconds = Math.max(0, ms) / 1000;
    const minutes = Math.floor(seconds / 60);
    return `${String(minutes).padStart(2, '0')}:${(seconds - minutes * 60).toFixed(1).padStart(4, '0')}`;
}

/**
 * The preset dropdown of a track or its X-Touch encoder picked a program: it replaces the program in effect at the
 * play position: the file's program change there (also while playing or paused: the coils get it at once; later
 * changes stay), else the track's program at the start (its preset, saved with the song). The first time per track and
 * song a note says that the track changes its program during the song and only this one was replaced. Returns why
 * nothing changed, if so (show mode: presets are locked, also in Live mode).
 */
export function changeTrackProgram(channel: number, program: number): string | undefined {
    if (refusedInShowMode('Changing presets')) {
        return 'Changing presets is locked in show mode';
    }
    const mixer = getMixer();
    const live = media_state.type !== MediaFileType.midi || media_state.live || !currentMidiFile || !currentTempoMap;
    if (live) {
        mixer?.setProgramForChannel(channel, program);
        return undefined;
    }
    const position = media_state.positionMs ?? 0;
    const changes = laterProgramChanges(currentMidiFile, channel)
        .map((pc) => ({...pc, ms: currentTempoMap.tickToMs(pc.tick)}));
    const change = changes.filter((pc) => pc.ms <= position).pop();
    if (!change) {
        mixer?.setProgramForChannel(channel, program);
    } else if (change.program !== program) {
        const edited = editData((data) => {
            setProgramChangeAt(data, channel, change.tick, program);
            return undefined;
        }, `program ${channel} ${change.tick}`);
        if (!edited) {
            return undefined;
        }
        adoptEdits();
        // In effect at the position: the coils switch at once (also paused, and stopped at a cue point after it)
        playMidiEvent({channel, deltaTime: 0, programNumber: program, type: 'programChange'})
            .catch((e) => console.error('Sending program change', e));
        getMixer()?.updatePhysicalMixer();
    }
    noteChangesOnce('program', channel, changes, change);
    return undefined;
}

/**
 * The first edit per track, kind and song of a track that changes its program / glide time during the song: a note
 * says that only the change at the play position (or the value at the start) was replaced
 */
function noteChangesOnce(kind: 'program' | 'glide', channel: number, changes: Array<{ms: number}>,
                         change: {ms: number} | undefined) {
    const key = `${media_state.settingsKey}:${kind}:${channel}`;
    if (changes.length === 0 || programNoteShown.has(key)) {
        return;
    }
    programNoteShown.add(key);
    const name = getMixer()?.getChannelName(channel) ?? `Channel ${channel + 1}`;
    const thing = kind === 'program' ? 'program' : 'glide time';
    const what = change ? `the change at ${songTime(change.ms)}` :
        `the ${thing} at the start (until the first change at ${songTime(changes[0].ms)})`;
    processIPC?.send(IPC_CONSTANTS_TO_RENDERER.noteFlash, {
        ms: PROGRAM_NOTE_MS,
        text: `${name} changes its ${thing} ${changes.length} time${changes.length === 1 ? '' : 's'} (the ` +
            `${kind === 'program' ? 'P' : 'G'}… marks on its lane): only ${what} was replaced.`,
    });
}

// The glide fader / encoder over a glide change of the file: the file is edited at most this often per change while
// it moves (key: channel and tick of the change)
const glideEditThrottle = new SendThrottle<string>(100);

/**
 * The glide fader of a track (menu) or its X-Touch encoder was moved: like the preset dropdown, it changes the file's
 * glide changes (CC 5) in effect at the play position if there is one (also while playing or paused: the coils get it
 * at once; later changes stay), else the track's glide time at the start (sent to the coils at once, saved with the
 * song). Returns why nothing changed, if so (show mode: glide times are locked, also in Live mode).
 */
export function changeTrackGlide(channel: number, value: number): string | undefined {
    if (refusedInShowMode('Changing the glide time')) {
        return 'Changing the glide time is locked in show mode';
    }
    const mixer = getMixer();
    const live = media_state.type !== MediaFileType.midi || media_state.live || !currentMidiFile || !currentTempoMap;
    if (live) {
        mixer?.setGlideForChannel(channel, value);
        return undefined;
    }
    const position = media_state.positionMs ?? 0;
    const changes = laterChanges(currentMidiFile, channel, 'glide')
        .map((c) => ({...c, ms: currentTempoMap.tickToMs(c.tick)}));
    const change = changes.filter((c) => c.ms <= position).pop();
    if (!change) {
        mixer?.setGlideForChannel(channel, value);
    } else {
        const cc = Math.max(0, Math.min(127, Math.round(value)));
        const song = media_state.settingsKey;
        glideEditThrottle.run(`${channel}:${change.tick}`, () => {
            // Another song loaded meanwhile (a delayed value of a drag): not into that one
            if (media_state.settingsKey !== song) {
                return;
            }
            const edited = editData((data) => {
                setGlideAt(data, channel, change.tick, cc);
                return undefined;
            }, `glide ${channel} ${change.tick}`);
            adoptEdits();
            if (edited) {
                // In effect at the position: the coils get it at once (in every state, like the program)
                sendGlide(channel, cc).catch((e) => console.error('Sending glide', e));
                mixer?.updatePhysicalMixer();
                sendEditState();
            }
        });
    }
    noteChangesOnce('glide', channel, changes, change);
    return undefined;
}

/** Pan recorded during playback (PanRecorder.ts) into the file, once the song is stopped: one undo step */
function writeRecordedPan() {
    // Recorded with Record pan armed before show mode: written once show mode is off
    if (isShowMode()) {
        return;
    }
    // Not for a track that was deleted (or moved) while it was recorded: that would bring its channel back
    const present = new Set(currentMidiFile?.tracks.flatMap((track) => track.filter((e) => e.type === 'noteOn')
        .map((e) => (e as {channel: number}).channel)) ?? []);
    const stretches = takeFinishedPanStretches().filter((s) => present.has(s.channel));
    if (stretches.length === 0 || !currentMidiFile || media_state.type !== MediaFileType.midi) {
        return;
    }
    let written = 0;
    editData((data) => {
        for (const s of stretches) {
            written += replacePanRange(data, s.channel, msToTick(s.fromMs), msToTick(s.toMs),
                s.points.map((p) => ({pan: p.pan, tick: msToTick(p.ms)})));
        }
        return `Pan recorded: ${written} value${written === 1 ? '' : 's'} in ${stretches.length} stretch` +
            `${stretches.length === 1 ? '' : 'es'} (Undo takes it back)`;
    });
    adoptEdits();
    for (const channel of new Set(stretches.map((s) => s.channel))) {
        getMixer()?.clearPanOverride(channel, filePanAt(channel, media_state.positionMs ?? 0));
    }
}

/** MIDI channels that several tracks of the file use */
function sharedChannels(data: typeof currentMidiFile) {
    const tracksOf = new Map<number, number>();
    for (const track of data.tracks) {
        new Set(track.filter((e) => 'channel' in e).map((e) => (e as {channel: number}).channel))
            .forEach((channel) => tracksOf.set(channel, (tracksOf.get(channel) ?? 0) + 1));
    }
    return [...tracksOf].filter(([, count]) => count > 1).map(([channel]) => channel).sort((a, b) => a - b);
}

/** Tracks moved off a shared channel start with its preset and glide time */
function takeOverChannelSettings(channel: number, moves: Array<{to: number}>) {
    const mixer = getMixer();
    const program = mixer?.getProgramFor(channel);
    if (mixer && program !== undefined) {
        moves.forEach((m) => mixer.setProgramForChannel(m.to, program));
    }
    const glide = mixer?.getGlideFor(channel);
    if (mixer && glide !== undefined) {
        moves.forEach((m) => mixer.setGlideForChannel(m.to, glide));
    }
}

/**
 * Settings outside the file that an edit changed with it (a track's Volume knob, its glide fader): by the file version
 * the edit made, so undo sets them back and redo again
 */
const editEffects = new WeakMap<object, {undo: () => any, redo: () => any}>();

/**
 * Values drawn on a track's lane (pan, volume, glide time, any CC): they replace the file's from fromMs to toMs; after
 * toMs the value the line had there before returns, unless `carry`: then the last drawn value holds to the end of
 * the song (the controller's later changes on the channel are removed, in the same undo step). No points: removes the file's value(s) at fromMs (a point removed on the lane).
 * - Pan: the file's pans play from then on, not a fixed pan of the knob.
 * - Volume: a modifier on top of the Volume knob (MixerState.fileVolumeFactor). On a track that doesn't fade yet the
 *   line is at 100 % everywhere: the file's volumes of the channel become one full volume (CC 7 = 127) at the start
 *   before the drawn values are written, and the knob's value is saved with the song (it no longer comes from the
 *   file's start volume when the song is loaded again). So nothing changes outside the drawn sections.
 *   A line that ends up without changes but not at 100 % (drawn before the first note only, its only change removed):
 *   the knob takes that value (knob × value / 127) and the file gets 100 %; undo sets the knob back. The only case
 *   where drawing moves the knob.
 * - Glide time: values before the track's first note set the glide fader (the start value, like the program); the
 *   file gets changes after it only. Undo sets the fader back.
 * - Volume of a channel that several file tracks share: refused (their volumes are ignored).
 */
function drawController(request: {channel: number, cc: number, fromMs: number, toMs?: number, carry?: boolean,
    points: Array<{ms: number, value: number}>}) {
    const {channel, cc} = request;
    if (!currentMidiFile) {
        return;
    }
    const mixer = getMixer();
    let fromTick = msToTick(request.fromMs);
    // carry: the last drawn value holds to the end of the song (the controller's later changes go)
    const toTick = request.toMs === undefined || request.carry ? Number.POSITIVE_INFINITY : msToTick(request.toMs);
    let points = request.points.map((p) => ({tick: msToTick(p.ms), value: p.value}));
    // The value after the drawn range (undefined: the file's, see replaceCcRange)
    let restore: ((fileValue: number | undefined) => number | undefined) | undefined;
    // The value playing before the range, if not the file's (glide time: the glide fader)
    let valueBefore: number | undefined;
    let effect: {undo: () => any, redo: () => any} | undefined;
    let toFullVolume = false;
    let foldedStart: number | undefined;
    if (cc === VOLUME_CC) {
        const volumes = channelVolumes(currentMidiFile).get(channel);
        if (volumes?.shared) {
            toast('Several tracks of the file share this channel; move them to free channels first',
                ToastSeverity.warning);
            return;
        }
        if (!(volumes?.changes.length > 0) && points.length > 0) {
            toFullVolume = true;
            restore = () => 127;
        }
    } else if (cc === GLIDE_CC) {
        const first = firstNoteTicks(currentMidiFile).get(channel);
        const start = first === undefined ? [] : points.filter((p) => p.tick <= first);
        const startGlide = mixer?.getStartGlide(channel) ?? 0;
        // After the range: the file's change in effect there, else the start value (the glide fader)
        restore = () => laterChanges(currentMidiFile, channel, 'glide').filter((c) => c.tick <= toTick).pop()?.value ??
            startGlide;
        const startAfter = start.length > 0 ? start[start.length - 1].value : startGlide;
        if (first !== undefined) {
            const tickFrom = start.length > 0 ? first + 1 : fromTick;
            valueBefore = laterChanges(currentMidiFile, channel, 'glide').filter((c) => c.tick < tickFrom).pop()?.value ??
                startAfter;
        }
        if (mixer && start.length > 0) {
            const after = startAfter;
            const setting = mixer.getGlideFor(channel);
            effect = {
                redo: () => mixer.setGlideForChannel(channel, after),
                undo: () => setting === undefined ? mixer.clearGlideForChannel(channel) :
                    mixer.setGlideForChannel(channel, setting),
            };
            points = points.filter((p) => p.tick > first);
            fromTick = Math.max(fromTick, first + 1);
        }
    }
    const done = editData((data) => {
        if (toFullVolume) {
            setConstantCc(data, channel, VOLUME_CC, 127);
        }
        if (toTick >= fromTick) {
            replaceCcRange(data, channel, cc, fromTick, toTick, points, restore, valueBefore);
        }
        // A volume line without changes that isn't at 100 %: the knob takes its value, the file gets 100 % (the
        // line is a modifier on top of the knob, and a track without a fade plays the knob alone)
        const volumes = cc === VOLUME_CC ? channelVolumes(data).get(channel) : undefined;
        if (volumes && !volumes.shared && volumes.changes.length === 0 && volumes.start !== undefined &&
            volumes.start !== 127) {
            foldedStart = volumes.start;
            setConstantCc(data, channel, VOLUME_CC, 127);
        }
        return undefined;
    });
    if (!done) {
        return;
    }
    if (mixer && foldedStart !== undefined) {
        const knob = mixer.getTrackVolume(channel);
        const knobAfter = knob * foldedStart / 127;
        effect = {redo: () => mixer.setTrackVolume(channel, knobAfter), undo: () => mixer.setTrackVolume(channel, knob)};
    } else if (toFullVolume && mixer) {
        // The knob keeps its value, now saved with the song
        mixer.setTrackVolume(channel, mixer.getTrackVolume(channel));
    }
    if (effect) {
        effect.redo();
        editEffects.set(currentMidiFile, effect);
    }
    if (cc === PAN_CC) {
        // The file's pans play now, not a fixed pan of the knob
        mixer?.clearPanOverride(channel, filePanAt(channel, media_state.positionMs ?? 0));
    }
}

/**
 * "Keep ... constant": all of the track's values of the controller go, one for the whole song.
 * - Pan: the pan knob's position (the track's fixed pan if it has one, else the file's first pan).
 * - Volume: full volume (CC 7 = 127), so only the Volume knob acts; the knob keeps its value.
 * - Glide time: the changes after the start go; the glide fader applies to the whole song.
 * - Any other CC: the value at the play position.
 */
function keepControllerConstant(channel: number, cc: number) {
    if (!currentMidiFile) {
        return;
    }
    const mixer = getMixer();
    if (cc === GLIDE_CC) {
        editData((data) => {
            removeChanges(data, channel, 'glide');
            return undefined;
        });
        return;
    }
    if (cc === VOLUME_CC && channelVolumes(currentMidiFile).get(channel)?.shared) {
        toast('Several tracks of the file share this channel; move them to free channels first', ToastSeverity.warning);
        return;
    }
    const value = cc === PAN_CC ? mixer?.getPan(channel) ?? 64 : cc === VOLUME_CC ? 127 :
        controllerValueAt(currentMidiFile, channel, cc, msToTick(media_state.positionMs ?? 0)) ?? 0;
    const name = cc === PAN_CC ? 'pan' : cc === VOLUME_CC ? 'volume' : `CC ${cc}`;
    const done = editData((data) => {
        const removed = setConstantCc(data, channel, cc, value);
        return `Channel ${channel + 1}: ${removed} ${name} value${removed === 1 ? '' : 's'} replaced by one ` +
            `(${cc === PAN_CC ? panText(value) : value}; undo with Ctrl+Z)`;
    });
    if (done && cc === PAN_CC) {
        // The file's (now constant) pan plays, not a fixed pan of the knob
        mixer?.clearPanOverride(channel, value);
    }
}

/** Pan as the knob shows it: C, L1..L64, R1..R63 */
function panText(pan: number) {
    return pan === 64 ? 'C' : pan < 64 ? `L${64 - pan}` : `R${pan - 64}`;
}

/**
 * After undo / redo: the pan knobs of tracks without a fixed pan show the file's first pan again ("Keep pan constant"
 * undone: the one before)
 */
function refreshFilePans() {
    const pans = new Map<number, number>();
    for (const track of currentMidiFile?.tracks ?? []) {
        for (const event of track) {
            if (event.type === 'controller' && event.controllerType === 10 && !pans.has(event.channel)) {
                pans.set(event.channel, event.value);
            }
        }
    }
    getMixer()?.setFilePans(pans);
}

function msToTick(ms: number) {
    return Math.max(0, Math.round(currentTempoMap?.msToTick(ms) ?? 0));
}

/**
 * Where a change added at the play position goes: at or before it (rounded to the nearest tick it could land just
 * after the position, and the dropdown there would still show the change before), after the start
 */
function addTick(ms: number) {
    return Math.max(1, Math.floor((currentTempoMap?.msToTick(ms) ?? 0) + 1e-6));
}

/** A change added there would be part of the track's start (SongStart.ts): refused with a note */
function beforeFirstNote(channel: number, ms: number) {
    if (!currentMidiFile || !isTrackStart(firstNoteTicks(currentMidiFile), channel, addTick(ms))) {
        return false;
    }
    toast('Before the track\'s first note, the preset dropdown and glide fader set its start values');
    return true;
}

async function saveAs() {
    const song = currentSongForSaving();
    if (!song || !mainWindow) {
        return;
    }
    const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: song.source,
        filters: [{extensions: ['mid', 'midi'], name: 'MIDI files'}],
        title: 'Save the song as',
    });
    if (result.canceled || !result.filePath) {
        return;
    }
    // From now on the loaded song is the new file
    setCurrentMidiSource(result.filePath);
    await writeMidiSettings({...song, name: path.basename(result.filePath), source: result.filePath});
    toast(`Saved as ${path.basename(result.filePath)}`);
}

async function handle(request: MidiEditRequest) {
    // The preset and the glide time check show mode themselves (also for the X-Touch)
    if (request.kind === 'trackProgram') {
        changeTrackProgram(request.channel, request.program);
        return;
    }
    if (request.kind === 'trackGlide') {
        changeTrackGlide(request.channel, request.value);
        return;
    }
    if (refusedInShowMode('Editing tracks')) {
        return;
    }
    switch (request.kind) {
        case 'transpose':
            editData((data) => {
                transposeChannel(data, request.channel, request.semitones);
                return undefined;
            });
            break;
        case 'simplifyChords':
            editData((data) => {
                const removed = simplifyChords(data, request.channel, request.keep);
                return removed > 0 ? `${removed} chord note${removed === 1 ? '' : 's'} removed` : 'No chords found';
            });
            break;
        case 'limitVoices':
            editData((data) => {
                const changed = limitVoices(data, request.channel, request.voices);
                return changed > 0 ? `${changed} note${changed === 1 ? '' : 's'} ended early` :
                    `Never more than ${request.voices} notes at once already`;
            });
            break;
        case 'programAt':
            if (beforeFirstNote(request.channel, request.ms)) {
                break;
            }
            editData((data) => {
                setProgramChangeAt(data, request.channel, addTick(request.ms), request.program);
                return undefined;
            });
            break;
        case 'removeProgram': {
            const kind = 'program';
            editData((data) => {
                if (request.ms === undefined) {
                    removeChanges(data, request.channel, kind);
                    return undefined;
                }
                // The change at that position (the list the screen shows is in ms)
                const tick = msToTick(request.ms);
                const nearest = laterChanges(data, request.channel, kind)
                    .reduce((best, c) => best === undefined || Math.abs(c.tick - tick) < Math.abs(best.tick - tick) ?
                        c : best, undefined as {tick: number} | undefined);
                if (nearest) {
                    removeChanges(data, request.channel, kind, nearest.tick);
                }
                return undefined;
            });
            break;
        }
        case 'splitChannel': {
            let moves: ReturnType<typeof splitChannel> = [];
            editData((data) => {
                moves = splitChannel(data, request.channel);
                if (moves.length === 0) {
                    return 'No free channel left';
                }
                return moves.map((m) => `${m.name ?? `Track ${m.track + 1}`} -> channel ${m.to + 1}`).join(', ');
            });
            takeOverChannelSettings(request.channel, moves);
            break;
        }
        case 'splitAllChannels': {
            const movesByChannel = new Map<number, ReturnType<typeof splitChannel>>();
            let staying = 0;
            editData((data) => {
                for (const channel of sharedChannels(data)) {
                    const sharing = data.tracks.filter((t) => t.some((e) => 'channel' in e && e.channel === channel));
                    const moves = splitChannel(data, channel);
                    movesByChannel.set(channel, moves);
                    staying += sharing.length - 1 - moves.length;
                }
                const moved = [...movesByChannel.values()].reduce((n, moves) => n + moves.length, 0);
                // Tracks that stay shared: a warning (it pops up), the rest only goes to the log
                return staying > 0 ? undefined : `${moved} track${moved === 1 ? '' : 's'} moved to free channels.`;
            });
            if (staying > 0) {
                toast(`${staying} track${staying === 1 ? '' : 's'} still share${staying === 1 ? 's' : ''} a channel: ` +
                    'no free channel left.', ToastSeverity.warning);
            }
            movesByChannel.forEach((moves, channel) => takeOverChannelSettings(channel, moves));
            break;
        }
        case 'deleteTrack':
            editData((data) => {
                deleteChannel(data, request.channel);
                return `Channel ${request.channel + 1} deleted (undo with Ctrl+Z)`;
            });
            break;
        case 'removeAllPrograms':
            editData((data) => {
                let removed = 0;
                for (let channel = 0; channel < 16; ++channel) {
                    removed += removeProgramChanges(data, channel);
                }
                return removed > 0 ? `${removed} program change${removed === 1 ? '' : 's'} removed` :
                    'No program changes after the start';
            });
            break;
        case 'resetPresets': {
            // Every track's preset and every program change of the file (also later ones, which the track presets
            // don't replace): the first preset, channel 10 a drum preset if there is one. Also while playing: only
            // values change, the player takes the edited file (undo restores the file's program changes)
            const mixer = getMixer();
            const names = getUIConfig().syncedConfig.midiPrograms;
            const drums = drumPresetIndex(names, getUIConfig().syncedConfig.midiDrumPrograms);
            const programFor = (channel: number) => channel === 9 && drums >= 0 ? drums : 0;
            let changed = 0;
            const needed = currentMidiFile && media_state.type === MediaFileType.midi &&
                setAllPrograms(structuredClone(currentMidiFile), programFor) > 0;
            if (needed && !editData((data) => {
                changed = setAllPrograms(data, programFor);
                return undefined;
            })) {
                break;
            }
            // Sent to the coils at once (the program in effect is now the same everywhere on the channel)
            for (const channel of mixer?.getChannels() ?? []) {
                if (typeof channel === 'number') {
                    mixer.setProgramForChannel(channel, programFor(channel));
                }
            }
            toast(`All tracks use "${names[0]}"` + (drums >= 0 ? `, channel 10 "${names[drums]}"` : '') +
                (changed > 0 ? ` (${changed} program change${changed === 1 ? '' : 's'} of the file changed too; ` +
                    'Undo takes them back)' : ''));
            break;
        }
        case 'sustainOff':
            setSongSustainOff(media_state.settingsKey, request.channel, request.off);
            if (request.off) {
                // A pedal that is down now would hold the notes
                await playMidiMessage(buildControllerMessage(SUSTAIN_CC, 0, request.channel));
            }
            break;
        case 'ccRange':
            drawController(request);
            break;
        case 'ccConstant':
            keepControllerConstant(request.channel, request.cc);
            break;
        case 'panRecord':
            setPanRecordArmed(request.channel, request.on);
            break;
        case 'undo': {
            lastMerge = undefined;
            const effect = editEffects.get(currentMidiFile);
            if (!undoMidiEdit()) {
                toast('Nothing to undo');
            } else {
                editPending = true;
                effect?.undo();
                refreshFilePans();
            }
            break;
        }
        case 'redo':
            lastMerge = undefined;
            if (!redoMidiEdit()) {
                toast('Nothing to redo');
            } else {
                editPending = true;
                editEffects.get(currentMidiFile)?.redo();
                refreshFilePans();
            }
            break;
        case 'save': {
            lastMerge = undefined;
            const song = currentSongForSaving();
            if (song) {
                await writeMidiSettings(song);
                toast(`Saved ${song.name}`);
            }
            break;
        }
        case 'saveAs':
            lastMerge = undefined;
            await saveAs();
            break;
    }
    adoptEdits();
    sendEditState();
}

export function registerMidiEditIPC(ipc: MainIPC) {
    processIPC = ipc;
    ipc.on(IPC_CONSTANTS_TO_MAIN.midiEdit, (request: MidiEditRequest) => {
        handle(request).catch((e) => {
            console.error('Track tools', e);
            toast(`Failed: ${e?.message || e}`, ToastSeverity.error);
        });
    });
    // Settings changes come from many places: the state is checked regularly (sent only when it changed)
    setInterval(sendEditState, STATE_CHECK_MS);
    // Recorded pan goes into the file once the song is stopped
    setInterval(writeRecordedPan, PAN_WRITE_CHECK_MS);
}
