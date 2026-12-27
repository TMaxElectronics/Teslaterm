import React, {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from "react";
import {IPC_CONSTANTS_TO_MAIN} from "../../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER} from "../../../common/IPCConstantsToRenderer";
import {drumPresetIndex} from "../../../common/DrumPreset";
import {MidiEditRequest, MidiEditState} from "../../../common/MidiEditTypes";
import {glideChangeAt, programChangeAt} from "../../../common/SongTimeline";
import {formatGlide, GLIDE_CC_MAX, glideMaxOrDefault} from "../../../common/Glide";
import {controllerLabel, GLIDE_CC, PAN_CC, VOLUME_CC} from "../../../common/ControllerNames";
import {CoilInfo} from "../CoilModel";
import {processIPC} from "../../ipc/IPCProvider";
import {Hint, Icon} from "../../TTWidgets";
import {actions} from "../Actions";
import {HFader} from "../Controls";
import {formatTime, isPaused, isPlaying, positionNow, ScreenModel, useTicker} from "../ScreenModel";

/*
 * Track tools of the Music tab (main/midi/MidiEdits.ts): a right-click menu on a MIDI track (transpose, simplify
 * chords, limit the notes at once, sustain pedal off, glide time, program changes), and Undo / Redo / Save / Save as with the
 * VMS editor's hotkeys (Ctrl+Z, Ctrl+Y or Ctrl+Shift+Z, Ctrl+S, Ctrl+Shift+S).
 */

const EMPTY_STATE: MidiEditState = {
    available: false, canRedo: false, canUndo: false, panRecord: [], sustainOff: [], unsaved: false,
};
let editState = EMPTY_STATE;
const listeners = new Set<() => any>();
let listening = false;

function subscribe(listener: () => any) {
    // Not at module load: the IPC is set up later
    if (!listening) {
        listening = true;
        processIPC.on(IPC_CONSTANTS_TO_RENDERER.midiEditState, (state: MidiEditState) => {
            editState = state;
            listeners.forEach((l) => l());
        });
    }
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useMidiEditState() {
    return useSyncExternalStore(subscribe, () => editState);
}

export function sendMidiEdit(request: MidiEditRequest) {
    processIPC.send(IPC_CONSTANTS_TO_MAIN.midiEdit, request);
}

function isTyping(target: EventTarget | null) {
    return !!(target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable="true"]');
}

/** Ctrl+S / Ctrl+Shift+S / Ctrl+Z / Ctrl+Y for the loaded MIDI file, while `active` */
export function useMidiEditHotkeys(active: boolean) {
    useEffect(() => {
        if (!active) {
            return;
        }
        const onKey = (ev: KeyboardEvent) => {
            if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || document.querySelector('.modal.show')) {
                return;
            }
            const key = ev.key.toLowerCase();
            if (key === 's') {
                ev.preventDefault();
                sendMidiEdit({kind: ev.shiftKey ? 'saveAs' : 'save'});
            } else if (isTyping(ev.target)) {
                return;
            } else if (key === 'z' && !ev.shiftKey) {
                ev.preventDefault();
                sendMidiEdit({kind: 'undo'});
            } else if (key === 'y' || (key === 'z' && ev.shiftKey)) {
                ev.preventDefault();
                sendMidiEdit({kind: 'redo'});
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [active]);
}

/** Undo / Redo / Save / Save as, shown while there is something to undo or save */
/**
 * Undo, redo, save and save as for the MIDI file, in the transport bar right after the time (2 x 2). Always there (disabled when
 * there is nothing to do), so nothing moves when the first change is made; Save is highlighted while there are
 * unsaved changes.
 */
export function MidiFileTools() {
    const state = useMidiEditState();
    const button = (kind: MidiEditRequest['kind'], icon: string, label: string, hint: string, enabled: boolean,
                    accent = false) =>
        <Hint hint={hint}>
            <button type={'button'} className={'tt-transport-btn tt-file-btn' + (accent ? ' tt-file-btn-accent' : '')}
                aria-label={label} disabled={!state.available || !enabled}
                onClick={() => sendMidiEdit({kind} as MidiEditRequest)}>
                <Icon name={icon}/>
            </button>
        </Hint>;
    return <div className={'tt-file-tools'} role={'group'} aria-label={'MIDI file'}>
        {button('undo', 'arrow-counterclockwise', 'Undo', 'Undo the last track edit (Ctrl+Z)', state.canUndo)}
        {button('redo', 'arrow-clockwise', 'Redo', 'Redo (Ctrl+Y)', state.canRedo)}
        {button('save', 'save', 'Save', state.unsaved ?
            'Changes not saved yet: save the edits and settings into the MIDI file (Ctrl+S)' :
            'Nothing to save: the MIDI file has all edits and settings (Ctrl+S)', state.unsaved, state.unsaved)}
        {button('saveAs', 'download', 'Save as…', 'Save as a new MIDI file (Ctrl+Shift+S)', true)}
    </div>;
}

export interface TrackMenuPosition {
    x: number;
    y: number;
    channel: number;
    // Song position under the mouse (right-click on the lane), and the lane's scale
    atMs?: number;
    pxPerMs?: number;
}

// A right-click this close (px) to a program change marker on the lane picks that one
const PROGRAM_PICK_PX = 8;
// The glide fader shows the value it was moved to this long, until the change has come back from the main process
const GLIDE_ECHO_MS = 600;

/** The max glide time (ms) whose times a track shows: of the first of its coils whose UD3 has portamento */
export function trackGlideMax(coils: CoilInfo[]) {
    const first = coils.find((c) => c.glideMax !== null) ?? coils[0];
    return {first, maxMs: glideMaxOrDefault(first?.glideMax)};
}

/**
 * Glide time of the track (MIDI CC 5) as a fader, like the preset dropdown: it shows and changes the file's glide change
 * in effect at the play position (also while the song plays: the coils get it at once), else the track's glide time at
 * the start (sent to the coils at once, saved with the song). It follows the song: during playback and after a jump it
 * shows the glide time in effect there.
 */
function GlideFader(props: {model: ScreenModel, channel: number, startGlide: number, coils: CoilInfo[]}) {
    const {model, channel} = props;
    // The times are those of the first coil the track plays on whose UD3 has portamento (each UD3 has its own max
    // glide time, porta_max)
    const {maxMs} = trackGlideMax(props.coils);
    const format = (cc: number) => formatGlide(cc, maxMs);
    const change = glideChangeAt(model.timeline, channel, positionNow(model.media) ?? 0);
    const [moved, setMoved] = useState<{value: number, at: number}>();
    const fromSong = change ? change.value : props.startGlide;
    const value = moved && Date.now() - moved.at < GLIDE_ECHO_MS ? moved.value : fromSong;
    const pick = (cc: number) => {
        // Main decides by its own play position which one changes (main/midi/MidiEdits.ts changeTrackGlide)
        sendMidiEdit({channel, kind: 'trackGlide', value: cc});
        setMoved({at: Date.now(), value: cc});
    };
    const hint = 'How long each note slides from the previous note\'s pitch (portamento).';
    return <Hint hint={hint} placement={'right'} className={'tt-track-menu-fader'}>
        <HFader
            label={change ? `Glide time (from ${formatTime(change.ms)})` : 'Glide time'}
            value={value}
            min={0}
            max={GLIDE_CC_MAX}
            defaultValue={0}
            format={format}
            onChange={pick}
        />
    </Hint>;
}

/** The right-click menu of a MIDI track; the track is highlighted while it is open */
export function TrackToolsMenu(props: {model: ScreenModel, at: TrackMenuPosition, pxPerMs?: number,
    currentProgram: number | undefined, close: () => any,
    // The track's glide time at the start of the song (CC 5 value)
    startGlide: number,
    // The coils the track plays on (their max glide times); the first one's times are shown
    glideCoils: CoilInfo[],
    // Opens drawing a controller (pan, volume, glide time, any CC) on the track's lane
    onDraw?: (cc: number) => any,
    // The controller the bars under the notes show (header dropdown): its own group if not pan, volume or glide
    laneCc?: number,
    // "Normalize active tracks" (MusicPanel.tsx planNormalize): the hint says what it does or why it can't
    normalize?: {enabled: boolean, hint: string, run: () => any}}) {
    const {model, at} = props;
    const state = useMidiEditState();
    const menu = useRef<HTMLDivElement>(null);
    // Keep the menu on the screen: measured once it is drawn, then moved up / left as far as needed
    const [shift, setShift] = useState({x: 0, y: 0});
    useLayoutEffect(() => {
        const box = menu.current?.getBoundingClientRect();
        if (!box) {
            return;
        }
        // From the click position, not from where the menu is drawn: a menu as tall as the window (clamped to the top)
        // would otherwise move a bit further on every render, without end
        const margin = 4;
        const x = Math.max(-at.x, Math.min(0, window.innerWidth - margin - (at.x + box.width)));
        const y = Math.max(-at.y, Math.min(0, window.innerHeight - margin - (at.y + box.height)));
        if (x !== shift.x || y !== shift.y) {
            setShift({x, y});
        }
    });
    useEffect(() => {
        const onDown = (ev: MouseEvent) => {
            if (!menu.current?.contains(ev.target as Node)) {
                props.close();
            }
        };
        const onKey = (ev: KeyboardEvent) => ev.key === 'Escape' && props.close();
        window.addEventListener('mousedown', onDown, true);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('mousedown', onDown, true);
            window.removeEventListener('keydown', onKey);
        };
    }, []);
    // While the song plays: the play position (the glide fader, "Add ... at", the change to remove) moves on
    useTicker(isPlaying(model.media), 200);
    const stopped = !isPlaying(model.media) && !isPaused(model.media);
    const position = positionNow(model.media) ?? 0;
    // Changes are added after the track's first note only (before it, the dropdown and fader set the start values)
    const firstNoteMs = model.timeline?.notes?.[at.channel]?.[0];
    const afterStart = firstNoteMs !== undefined && position > firstNoteMs;
    const programs = model.timeline?.programs?.[at.channel] || [];
    const allPrograms = Object.values(model.timeline?.programs || {}).reduce((n, list) => n + list.length, 0);
    const sharedBy = model.timeline?.trackCounts?.[at.channel] ?? 1;
    // The program change to remove: the one right-clicked on the lane, else the one at the play position
    const picked = at.atMs !== undefined && props.pxPerMs ? programs.find((pc) =>
        Math.abs(pc.ms - at.atMs) * props.pxPerMs <= PROGRAM_PICK_PX) : undefined;
    const active = picked ?? programChangeAt(model.timeline, at.channel, position);
    // Changes of the glide time during the song (the glide bar)
    const glideChanges = model.timeline?.glides?.[at.channel]?.length ?? 0;
    const sustainOff = state.sustainOff.includes(at.channel);
    const panArmed = state.panRecord.includes(at.channel);
    // The file changes the track's pan during the song (as counted for the bar under its notes)
    const panChanges = Math.max(0, (model.timeline?.pans?.[at.channel]?.length ?? 1) - 1);
    const volumeChanges = Math.max(0, (model.timeline?.volumes?.[at.channel]?.length ?? 1) - 1);
    // Volumes of a channel that several file tracks share are ignored: not drawn either
    const volumeHint = sharedBy > 1 ? 'Tracks that share a channel have one volume: move them to free channels first.' :
        undefined;
    const custom = props.laneCc !== undefined && ![PAN_CC, VOLUME_CC, GLIDE_CC].includes(props.laneCc) ?
        props.laneCc : undefined;
    const customChanges = custom === undefined ? 0 :
        Math.max(0, (model.timeline?.ccs?.[custom]?.[at.channel]?.length ?? 1) - 1);
    const drawItem = (cc: number, label: string, enabled = true, hint?: string) => props.onDraw &&
        <Hint hint={!stopped ? 'Stop the song first' : hint ?? 'Turns the track\'s lane into a curve you can draw on.'}
            placement={'right'}>
            <button type={'button'} className={'dropdown-item'} disabled={!stopped || !enabled} onClick={() => {
                props.onDraw(cc);
                props.close();
            }}>{label}</button>
        </Hint>;
    const run = (request: MidiEditRequest) => {
        sendMidiEdit(request);
        props.close();
    };
    const item = (label: string, request: MidiEditRequest, enabled = true, hint?: string) => {
        const element = <button type={'button'} className={'dropdown-item'} disabled={!enabled}
            onClick={() => run(request)}>{label}</button>;
        return hint ? <Hint hint={hint} placement={'right'}>{element}</Hint> : element;
    };
    const header = (text: string) => <div className={'dropdown-header'}>{text}</div>;
    const editHint = stopped ? undefined : 'Stop the song first';
    const style: React.CSSProperties = {
        left: Math.max(0, at.x + shift.x),
        maxHeight: '100vh',
        overflowY: 'auto',
        top: Math.max(0, at.y + shift.y),
    };
    return <div ref={menu} className={'dropdown-menu show tt-track-menu'} style={style} role={'menu'}
        onContextMenu={(ev) => ev.preventDefault()}>
        {header(`Channel ${at.channel + 1}`)}
        {header('Transpose')}
        <div className={'tt-track-menu-row'}>
            {[[-12, '−12'], [-1, '−1'], [1, '+1'], [12, '+12']].map(([n, label]) =>
                <button key={label} type={'button'} className={'btn btn-outline-secondary btn-sm'} disabled={!stopped}
                    onClick={() => run({channel: at.channel, kind: 'transpose', semitones: n as number})}>
                    {label}
                </button>)}
        </div>
        {header('Chords')}
        {item('Simplify chords: keep the highest note', {channel: at.channel, keep: 'highest', kind: 'simplifyChords'},
            stopped, editHint ?? 'Notes starting together become one: the highest (usually the melody)')}
        {item('Simplify chords: keep the lowest note', {channel: at.channel, keep: 'lowest', kind: 'simplifyChords'},
            stopped, editHint ?? 'Notes starting together become one: the lowest (the bass)')}
        {header('Limit to notes at once')}
        <div className={'tt-track-menu-row'}>
            {[1, 2, 3, 4].map((n) =>
                <Hint key={n} hint={editHint ??
                    `At most ${n} note${n === 1 ? '' : 's'} at once: a new note ends the oldest one`}>
                    <button type={'button'} className={'btn btn-outline-secondary btn-sm'} disabled={!stopped}
                        onClick={() => run({channel: at.channel, kind: 'limitVoices', voices: n})}>{n}</button>
                </Hint>)}
        </div>
        <div className={'dropdown-divider'}/>
        {item((sustainOff ? '✓ ' : '') + 'Ignore the sustain pedal', {channel: at.channel, kind: 'sustainOff',
            off: !sustainOff}, true, 'Notes of this track end at their note-off, without the sustain pedal.')}
        <div className={'dropdown-divider'}/>
        <GlideFader model={model} channel={at.channel} startGlide={props.startGlide} coils={props.glideCoils}/>
        {drawItem(GLIDE_CC, 'Draw the glide time on the lane')}
        {item(`Keep glide time constant${glideChanges > 0 ? ` (${glideChanges} changes)` : ''}`,
            {cc: GLIDE_CC, channel: at.channel, kind: 'ccConstant'}, stopped && glideChanges > 0,
            editHint ?? (glideChanges > 0 ? 'Removes the changes; the glide time fader applies to the whole song.' :
                'The glide time of this track doesn\'t change during the song.'))}
        <div className={'dropdown-divider'}/>
        {header('Pan')}
        {item((panArmed ? '✓ ' : '') + 'Record pan while playing', {channel: at.channel, kind: 'panRecord',
            on: !panArmed}, true, 'Records turning this track\'s Pan knob into the file while the song plays.')}
        {drawItem(PAN_CC, 'Draw the pan on the lane')}
        {item(`Keep pan constant${panChanges > 0 ? ` (${panChanges} pan changes)` : ''}`,
            {cc: PAN_CC, channel: at.channel, kind: 'ccConstant'}, stopped && panChanges > 0,
            editHint ?? (panChanges > 0 ? 'Removes the pan changes; the track stays where the Pan knob is.' :
                'This track has no pan changes.'))}
        <div className={'dropdown-divider'}/>
        {header('Volume')}
        {drawItem(VOLUME_CC, 'Draw the volume on the lane', !volumeHint, volumeHint ??
            'Draws the volume over the song on top of the Volume knob (100 % = as the knob says).')}
        {item(`Keep volume constant${volumeChanges > 0 ? ` (${volumeChanges} changes)` : ''}`,
            {cc: VOLUME_CC, channel: at.channel, kind: 'ccConstant'}, stopped && volumeChanges > 0 && !volumeHint,
            editHint ?? volumeHint ?? (volumeChanges > 0 ? 'Sets every volume change to 100 %; only the Volume knob acts.' :
                'The volume of this track doesn\'t change during the song.'))}
        {custom !== undefined && <>
            <div className={'dropdown-divider'}/>
            {header(controllerLabel(custom))}
            {drawItem(custom, `Draw ${controllerLabel(custom)} on the lane`)}
            {item(`Keep ${controllerLabel(custom)} constant${customChanges > 0 ? ` (${customChanges} changes)` : ''}`,
                {cc: custom, channel: at.channel, kind: 'ccConstant'}, stopped && customChanges > 0,
                editHint ?? (customChanges > 0 ? 'Keeps the value at the play position for the whole song.' :
                    'This track doesn\'t change it during the song.'))}
        </>}
        <div className={'dropdown-divider'}/>
        {header('Program changes')}
        {item(`Add a program change at ${formatTime(position)}`, {channel: at.channel, kind: 'programAt', ms: position,
            program: props.currentProgram ?? 0}, stopped && afterStart,
            !stopped ? 'Stop the song first' : !afterStart ? 'Go past the track\'s first note first' :
                'Adds a program change here; pick its program with the preset dropdown.')}
        {item(active ? `Remove the program change at ${formatTime(active.ms)} (P${active.program + 1})` :
            'Remove the program change here', {channel: at.channel, kind: 'removeProgram', ms: active?.ms},
            stopped && !!active, editHint ?? (active ? 'From there on the program before it applies' :
                'No program change at or before the play position'))}
        {item(`Remove all program changes (${programs.length})`, {channel: at.channel, kind: 'removeProgram'},
            stopped && programs.length > 0, editHint ?? 'The preset dropdown applies to the whole song then')}
        <div className={'dropdown-divider'}/>
        {header('Track')}
        {sharedBy > 1 && item(`Move to free channels (${sharedBy} tracks of the file share this one)`,
            {channel: at.channel, kind: 'splitChannel'}, stopped,
            editHint ?? 'Gives every track of the file on this channel a channel of its own.')}
        {item('Delete this track', {channel: at.channel, kind: 'deleteTrack'}, stopped, editHint ?? 'Removes the ' +
            'channel with all its notes and settings from the file (undo with Ctrl+Z)')}
        {header('Whole file')}
        {item(`Remove all program changes in this file (${allPrograms})`, {kind: 'removeAllPrograms'},
            stopped && allPrograms > 0, editHint ?? 'Removes the program changes during the song in every track.')}
        {props.normalize && <>
            {header('Mixer')}
            <Hint hint={props.normalize.hint} placement={'right'}>
                <button type={'button'} className={'dropdown-item'} disabled={!props.normalize.enabled}
                    onClick={() => {
                        props.normalize.run();
                        props.close();
                    }}>Normalize active tracks</button>
            </Hint>
        </>}
        <div className={'dropdown-divider'}/>
        {item('Undo', {kind: 'undo'}, state.canUndo && stopped)}
    </div>;
}

// Banners of the preset offer that were answered (song and problem): gone at once, also while main still works on it
const answeredPresetOffers = new Set<string>();

/**
 * A MIDI file whose program numbers don't fit the loaded VMS presets: offers to give every track the first preset
 * (channel 10 a drum preset, if there is one), also every program change of the file. Goes away when pressed.
 */
export function PresetOffer(props: {model: ScreenModel, programs: string[], drumPrograms?: number[]}) {
    const problem = props.model.media.presetProblem;
    const [, setAnswered] = useState(0);
    const key = `${props.model.media.title}|${problem}`;
    if (!problem || props.model.showMode || answeredPresetOffers.has(key)) {
        return null;
    }
    const drums = props.programs[drumPresetIndex(props.programs, props.drumPrograms)];
    return <div className={'tt-log-prompt'}>
        This file isn't prepared for the loaded VMS presets ({problem}).
        <span className={'tt-spacer'}/>
        <Hint hint={`Every track gets "${props.programs[0]}"` + (drums ? `, channel 10 "${drums}"` : '') +
            ', for the whole song.'}>
            <button type={'button'} className={'btn btn-outline-primary btn-sm'}
                onClick={() => {
                    answeredPresetOffers.add(key);
                    setAnswered((n) => n + 1);
                    sendMidiEdit({kind: 'resetPresets'});
                }}>
                Set all to preset 1{drums ? ` (channel 10: ${drums})` : ''}
            </button>
        </Hint>
    </div>;
}

// Songs whose banner about shared channels was answered (moved or left as it is): not shown again in this session
const answeredSharedChannels = new Set<string>();

/**
 * Several tracks of the MIDI file use one channel: they share one row and one set of settings (and their different
 * volumes are ignored). Offers to move them onto free channels ("Move to free channels" for every shared channel).
 */
export function SharedChannelsOffer(props: {model: ScreenModel}) {
    const {model} = props;
    const [, setAnswered] = useState(0);
    const counts = model.timeline?.trackCounts ?? {};
    const shared = Object.entries(counts).filter(([, n]) => n > 1).map(([channel, n]) => ({channel: Number(channel), n}));
    const key = model.media.title;
    if (shared.length === 0 || model.showMode || answeredSharedChannels.has(key)) {
        return null;
    }
    const answer = (split: boolean) => {
        answeredSharedChannels.add(key);
        setAnswered((n) => n + 1);
        if (split) {
            sendMidiEdit({kind: 'splitAllChannels'});
        }
    };
    const tracks = shared.reduce((sum, s) => sum + s.n, 0);
    const channels = shared.map((s) => s.channel + 1).join(', ');
    const volumes = (model.timeline?.sharedVolumes?.length ?? 0) > 0;
    const stopped = !isPlaying(model.media) && !isPaused(model.media);
    return <div className={'tt-log-prompt'}>
        {tracks} tracks of this file share channel{shared.length === 1 ? '' : 's'} {channels}, so they share one set
        of settings{volumes ? ' and their different volumes are ignored' : ''}.
        <span className={'tt-spacer'}/>
        <Hint hint={stopped ? 'Gives every track of the file a channel of its own (undo with Ctrl+Z).' :
            'Stop the song first'}>
            <button type={'button'} className={'btn btn-outline-primary btn-sm'} disabled={!stopped}
                onClick={() => answer(true)}>
                Move to free channels
            </button>
        </Hint>
        <button type={'button'} className={'btn btn-outline-secondary btn-sm'} onClick={() => answer(false)}>
            Leave as it is
        </button>
    </div>;
}
