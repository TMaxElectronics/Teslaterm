import {AsyncLocalStorage} from "async_hooks";
import {MidiData, MidiEvent} from "midi-file";
import {TempoMap} from "./TempoMap";
import {GLIDE_CC_KEY} from "../../common/Glide";
import {PAN_CC_KEY, VOLUME_CC_KEY} from "./MidiMessages";
import {firstNoteTicks, isTrackStart} from "./SongStart";

/** Exact length of a MIDI file in ms, following all tempo changes */
export function computeMidiDurationMs(data: MidiData): number {
    return new TempoMap(data).durationMs;
}

interface TimedEvent {
    ms: number;
    event: MidiEvent;
}

// A note that sounds at a position: its note on (and when), and the note off that came while the sustain pedal held it
interface HeldNote {
    ms: number;
    on: MidiEvent & {type: 'noteOn'};
    off?: MidiEvent;
}

// The state of the channels at a position: the last program, controllers (by "channel:cc") and pitch bend
interface ChannelState {
    programs: Map<number, MidiEvent>;
    controllers: Map<string, MidiEvent>;
    bends: Map<number, MidiEvent>;
}

/** The events of each channel as text (for comparing two versions of a file), notes and the rest apart */
function channelSignatures(events: TimedEvent[]) {
    const lists = new Map<number, {notes: string[], other: string[]}>();
    for (const {ms, event} of events) {
        if (!('channel' in event)) {
            continue;
        }
        let entry = lists.get(event.channel);
        if (!entry) {
            entry = {notes: [], other: []};
            lists.set(event.channel, entry);
        }
        if (event.type === 'noteOn' || event.type === 'noteOff') {
            entry.notes.push(`${ms}${event.type === 'noteOn' ? '+' : '-'}${event.noteNumber}/${event.velocity}`);
        } else if (event.type === 'controller') {
            entry.other.push(`${ms}c${event.controllerType}/${event.value}`);
        } else {
            const {deltaTime, ...rest} = event;
            entry.other.push(ms + JSON.stringify(rest));
        }
    }
    return new Map([...lists].map(([channel, entry]) =>
        [channel, entry.notes.join('|') + '#' + entry.other.join('|')]));
}

/** The value an event sets (program, controller value, bend), for comparing */
function valueOf(event: MidiEvent | undefined) {
    if (!event) {
        return undefined;
    }
    return event.type === 'programChange' ? event.programNumber : event.type === 'controller' ? event.value :
        event.type === 'pitchBend' ? event.value : undefined;
}

// Events within this time of each other are sent together
const SCHEDULE_SLACK_MS = 1;

// Program changes and glide times (CC 5) at the start of a track (up to its first note, SongStart.ts): the track's
// preset dropdown and glide setting decide instead (later ones play as they are in the file, see MidiRedirector.ts)
const startEvents = new WeakSet<MidiEvent>();

export function isSongStartEvent(event: MidiEvent) {
    return startEvents.has(event);
}
// Not sent again when jumping: the panic CCs (all sound off, reset all controllers, all notes off) would reset the
// channel on the UD3 again after its state was sent
const CHANNEL_MODE_CCS = [120, 121, 123];
// All sound off, all notes off
const SILENCING_CCS = [120, 123];
const SUSTAIN_CC = 64;
const NRPN_CCS = [98, 99];
const RPN_CCS = [100, 101];
// Data entry (MSB, LSB, increment, decrement) and the (N)RPN numbers: not reset to 0 when an edit removes them (data
// entry 0 would set e.g. the pitch bend range to 0)
const PARAMETER_CCS = [6, 38, 96, 97, ...NRPN_CCS, ...RPN_CCS];

// The channel state sent when playback starts goes to the UD3s at a limited rate (MidiSendQueue): the song's clock starts
// this much later. A few messages go at once
const LEAD_FREE_MESSAGES = 16;
const LEAD_MESSAGES_PER_MS = 1.5;
const MAX_LEAD_MS = 300;

function isChannelMode(event: MidiEvent) {
    return event.type === 'controller' && CHANNEL_MODE_CCS.includes(event.controllerType);
}

/**
 * Order of the events of one tick, over all tracks of the file: what sets up the channels comes before the notes. A
 * later track's setup would else reach a note that already plays, or end it (CC 121 with older UD3 firmware).
 */
enum TickOrder {
    channelMode,
    // Also the note offs of notes from before
    setup,
    // And whatever ends a note that starts in the same tick
    noteOn,
}

// While a song event is being played (also across the awaits on its way to the coils): when it should have happened
// (Date.now() time). The timer that plays it fires a bit late and unevenly; the PC preview uses this time instead, so
// its notes keep the song's exact timing.
const eventTime = new AsyncLocalStorage<number>();

export function playingEventTime(): number | undefined {
    return eventTime.getStore();
}

/**
 * Plays a MIDI file in real time: every event is due at its absolute time from the tempo map, so timing doesn't drift.
 * Supports pause and jumps; wherever it starts to play, the state of every channel (programs, controllers, pitch bend) is
 * sent first ("chased") so the song continues with the right sounds. Notes that started before that position and
 * still sound there start again (e.g. from a cue point in the middle of a note).
 */
export class MidiPlayer {
    public tempo: TempoMap;
    private events: TimedEvent[];
    // channelSignatures of `events`, once needed (replaceData)
    private signatures: Map<number, string> | undefined;
    private readonly playCallback: (ev: MidiEvent) => any;
    private readonly endCallback: () => any;
    private readonly ignoresPedal: (channel: number) => boolean;
    // The start of the song: 0, or the first note
    public readonly startMs: number;
    private nextIndex = 0;
    // Date.now() at song position 0 (while playing)
    private wallAtZero = 0;
    private timer: NodeJS.Timeout | undefined;
    private pausedAt: number | undefined = 0;
    // Where it last started to play, and whether the notes held there still have to start
    private startedAt = 0;
    private heldNotesDue = false;
    // Events from nextIndex on that were played already
    private sentEarly = new WeakSet<MidiEvent>();
    // prepare() ran, play() is still to come (playFrom sends the mixer's track state in between)
    private starting = false;
    // Playing (not stopped or paused); checked after every event, which may stop or pause the player
    private active = false;

    /**
     * @param skipStartSilence start at the first note instead of at 0
     * @param endCallback called when the song reached its end (not when it is stopped)
     * @param ignoresPedal channels whose sustain pedal is not played
     */
    public constructor(
        data: MidiData, tempo: TempoMap, skipStartSilence: boolean, playCallback: (ev: MidiEvent) => any,
        endCallback: () => any, ignoresPedal: (channel: number) => boolean,
    ) {
        this.tempo = tempo;
        this.playCallback = playCallback;
        this.endCallback = endCallback;
        this.ignoresPedal = ignoresPedal;
        this.events = MidiPlayer.timedEvents(data, tempo);
        this.startMs = skipStartSilence ? tempo.tickToMs(tempo.firstNoteTick) : 0;
    }

    /** All events of the file (except tempo) with their time, in playing order */
    private static timedEvents(data: MidiData, tempo: TempoMap): TimedEvent[] {
        const events: Array<TimedEvent & {tick: number, inTick: TickOrder, order: number}> = [];
        const firstNotes = firstNoteTicks(data);
        let order = 0;
        for (const track of data.tracks) {
            let tick = 0;
            // Notes of this track that start in the current tick
            const starting = new Set<string>();
            for (const event of track) {
                tick += event.deltaTime;
                if (event.deltaTime > 0) {
                    starting.clear();
                }
                let inTick = isChannelMode(event) ? TickOrder.channelMode : TickOrder.setup;
                if (event.type === 'noteOn' || event.type === 'noteOff') {
                    const note = `${event.channel}:${event.noteNumber}`;
                    if (event.type === 'noteOn' && event.velocity > 0) {
                        starting.add(note);
                    }
                    inTick = starting.has(note) ? TickOrder.noteOn : TickOrder.setup;
                }
                // Tempo is handled by the tempo map
                if (event.type !== 'setTempo') {
                    events.push({event, inTick, ms: 0, order: order++, tick});
                }
                if ((event.type === 'programChange' ||
                    (event.type === 'controller' && event.controllerType === GLIDE_CC_KEY)) &&
                    isTrackStart(firstNotes, event.channel, tick)) {
                    startEvents.add(event);
                }
            }
        }
        // Events of the same tick and kind keep the order of the tracks
        events.sort((a, b) => a.tick - b.tick || a.inTick - b.inTick || a.order - b.order);
        events.forEach((e) => e.ms = tempo.tickToMs(e.tick));
        return events;
    }

    /**
     * The loaded file was edited (track tools, undo, redo) while this player has it: from now on it plays the edited
     * data, from the same position and in time.
     * - Paused (or about to start): it only takes the data; play() sends the state and the notes there.
     * - Playing: only the channels whose events changed are touched. First what is due of the old data plays, so both
     *   versions are cut at the same moment. Then their notes that no longer sound stop (note off, one by one: all
     *   notes off would silence every channel on the UD3; a sustain pedal that is down is lifted for that), `resend`
     *   sends the mixer's track state of these channels (program, pan, glide time, volume), their programs,
     *   controllers and pitch bend are brought to the edited file's at the position, and the notes the edited file
     *   holds there start, like on resume. Notes that sound in both versions go on. Past the end of the edited file
     *   the song ends.
     */
    public replaceData(data: MidiData, tempo: TempoMap, resend: (channels: number[], atMs: number) => any) {
        const events = MidiPlayer.timedEvents(data, tempo);
        const before = this.signatures ?? channelSignatures(this.events);
        const after = channelSignatures(events);
        this.signatures = after;
        const changed = MidiPlayer.changedChannels(before, after);
        if (!this.active) {
            const modeSent = this.pausedAt !== undefined && this.channelModeSentAt(this.pausedAt);
            this.events = events;
            this.tempo = tempo;
            if (this.pausedAt !== undefined) {
                this.pausedAt = Math.max(0, Math.min(this.durationMs, this.pausedAt));
                this.moveTo(this.pausedAt);
                // prepare() sent them already: again after the track state, they would reset it (older UD3 firmware)
                if (modeSent) {
                    this.markChannelModeSent(this.pausedAt);
                }
                // About to start (playFrom): the mixer's track state it sent was for the old data
                if (this.starting && changed.size > 0) {
                    resend([...changed], this.pausedAt);
                }
            }
            return;
        }
        if (this.heldNotesDue) {
            // Started, but the clock still waits for the state play() sent (MAX_LEAD_MS): the notes at the start
            // position come from the edited data; the changed channels get their state again
            const oldEvents = this.events;
            const oldState = MidiPlayer.channelStateIn(oldEvents, this.nextIndex, this.ignoresPedal);
            this.events = events;
            this.tempo = tempo;
            this.moveTo(this.startedAt);
            // prepare() or play() sent the channel mode messages there; not again (they would reset the state)
            this.markChannelModeSent(this.startedAt);
            const setup = this.setupEventsAt(this.startedAt);
            setup.filter((event) => !('channel' in event) || !changed.has(event.channel))
                .forEach((event) => this.sentEarly.add(event));
            resend([...changed], this.startedAt);
            this.sendStateChanges(changed, oldState, MidiPlayer.channelStateIn(events, this.nextIndex, this.ignoresPedal),
                new Set(), (event) => this.playEarly(event));
            setup.filter((event) => 'channel' in event && changed.has(event.channel))
                .forEach((event) => this.playEarly(event));
            this.schedule();
            return;
        }
        const cut = Date.now() - this.wallAtZero + SCHEDULE_SLACK_MS;
        this.playDue(cut);
        if (!this.active) {
            return;
        }
        const oldEvents = this.events;
        const oldEnd = this.nextIndex;
        const firstAfter = events.findIndex((e) => e.ms > cut);
        const newEnd = firstAfter < 0 ? events.length : firstAfter;
        if (changed.size > 0) {
            const oldHeld = MidiPlayer.heldNotesIn(oldEvents, oldEnd, this.ignoresPedal);
            const newHeld = MidiPlayer.heldNotesIn(events, newEnd, this.ignoresPedal);
            const oldState = MidiPlayer.channelStateIn(oldEvents, oldEnd, this.ignoresPedal);
            const newState = MidiPlayer.channelStateIn(events, newEnd, this.ignoresPedal);
            const same = (a: HeldNote | undefined, b: HeldNote | undefined) => !!a && !!b && a.ms === b.ms &&
                a.on.velocity === b.on.velocity && !a.off === !b.off;
            // 1. The notes of the changed channels that don't sound in the edited file (or sound differently) stop
            const lifted = new Set<number>();
            for (const [key, note] of oldHeld) {
                const channel = note.on.channel;
                if (!changed.has(channel) || same(note, newHeld.get(key))) {
                    continue;
                }
                const pedal = oldState.controllers.get(`${channel}:${SUSTAIN_CC}`);
                if (!lifted.has(channel) && pedal?.type === 'controller' && pedal.value >= 64 &&
                    !this.ignoresPedal(channel)) {
                    lifted.add(channel);
                    this.playCallback({channel, controllerType: SUSTAIN_CC, deltaTime: 0, type: 'controller', value: 0});
                }
                this.playCallback({channel, deltaTime: 0, noteNumber: note.on.noteNumber, type: 'noteOff', velocity: 0});
            }
            this.events = events;
            this.tempo = tempo;
            this.nextIndex = newEnd;
            this.sentEarly = new WeakSet();
            // 2. The state of the changed channels at the position: the mixer's, then the file's
            resend([...changed], cut);
            this.sendStateChanges(changed, oldState, newState, lifted, (event) => this.playCallback(event));
            // 3. The notes the edited file holds there start (a lifted pedal also ended the ones it held)
            for (const [key, note] of newHeld) {
                const channel = note.on.channel;
                if (changed.has(channel) && (!same(note, oldHeld.get(key)) || (lifted.has(channel) && note.off))) {
                    this.playCallback(note.on);
                    if (note.off) {
                        this.playCallback(note.off);
                    }
                }
            }
        } else {
            this.events = events;
            this.tempo = tempo;
            this.nextIndex = newEnd;
            this.sentEarly = new WeakSet();
        }
        this.schedule();
    }

    /** Whether a channel mode message due at the position was sent already (prepare, play) */
    private channelModeSentAt(position: number) {
        for (let i = this.nextIndex; i < this.events.length && this.events[i].ms <= position + SCHEDULE_SLACK_MS; i++) {
            if (isChannelMode(this.events[i].event) && this.sentEarly.has(this.events[i].event)) {
                return true;
            }
        }
        return false;
    }

    /** The channel mode messages due at the position count as sent */
    private markChannelModeSent(position: number) {
        for (let i = this.nextIndex; i < this.events.length && this.events[i].ms <= position + SCHEDULE_SLACK_MS; i++) {
            if (isChannelMode(this.events[i].event)) {
                this.sentEarly.add(this.events[i].event);
            }
        }
    }

    /** MIDI channels whose events differ between two versions of the file (channelSignatures) */
    private static changedChannels(before: Map<number, string>, after: Map<number, string>) {
        const changed = new Set<number>();
        for (const channel of new Set([...before.keys(), ...after.keys()])) {
            if (before.get(channel) !== after.get(channel)) {
                changed.add(channel);
            }
        }
        return changed;
    }

    /**
     * Brings the state of the channels from `before` to `after` (only what differs; `lifted`: channels whose sustain
     * pedal was lifted, it goes down again if `after` has it down). The file's volume and pan always (`resend` sent the
     * mixer's, which may be the file's first pan). What `after` doesn't set any more goes back to the start value:
     * controllers 0 (not volume and pan: the mixer sent those; nor data entry and parameter numbers), pitch bend to
     * the middle.
     */
    private sendStateChanges(channels: Set<number>, before: ChannelState, after: ChannelState, lifted: Set<number>,
                             send: (event: MidiEvent) => any) {
        const inChannels = (channel: number) => channels.has(channel);
        for (const [channel, event] of after.programs) {
            if (inChannels(channel) && valueOf(event) !== valueOf(before.programs.get(channel))) {
                send(event);
            }
        }
        const controllerKeys = new Set([...before.controllers.keys(), ...after.controllers.keys()]);
        for (const key of controllerKeys) {
            const [channel, cc] = key.split(':').map(Number);
            if (!inChannels(channel)) {
                continue;
            }
            const event = after.controllers.get(key);
            const pedalAgain = cc === SUSTAIN_CC && lifted.has(channel);
            const mixed = cc === VOLUME_CC_KEY || cc === PAN_CC_KEY;
            if (valueOf(event) === valueOf(before.controllers.get(key)) && !pedalAgain && !(mixed && event)) {
                continue;
            }
            if (event) {
                send(event);
            } else if (!mixed && !PARAMETER_CCS.includes(cc) && !pedalAgain) {
                send({channel, controllerType: cc, deltaTime: 0, type: 'controller', value: 0});
            }
        }
        for (const channel of new Set([...before.bends.keys(), ...after.bends.keys()])) {
            const event = after.bends.get(channel);
            if (inChannels(channel) && valueOf(event) !== valueOf(before.bends.get(channel))) {
                send(event ?? {channel, deltaTime: 0, type: 'pitchBend', value: 0});
            }
        }
    }

    public get durationMs() {
        return this.tempo.durationMs;
    }

    /**
     * Gets ready to play from a position, paused there. Sends the channel mode messages the file has right there: with
     * older UD3 firmware each of them resets everything on all channels, so the track state has to follow them. play()
     * does the rest.
     */
    public async prepare(ms: number) {
        this.active = false;
        this.clearTimer();
        this.pausedAt = Math.max(0, Math.min(this.durationMs, ms));
        this.moveTo(this.pausedAt);
        this.starting = true;
        await Promise.all(this.setupEventsAt(this.pausedAt).filter(isChannelMode).map((event) => this.playEarly(event)));
    }

    public stop() {
        this.starting = false;
        this.active = false;
        this.clearTimer();
        this.pausedAt = undefined;
    }

    public pause() {
        this.starting = false;
        if (this.active) {
            this.pausedAt = this.positionMs();
            this.active = false;
            this.clearTimer();
        }
    }

    /**
     * Plays from the position it is paused at. First the state of every channel there (whatever silenced the notes also
     * reset the bends and the controllers, MidiProcessor_resetMidi), then the notes: the ones held at the position and
     * the ones that start right there. The song's clock waits until the UD3s can have the state, so these notes sound
     * with it and together.
     */
    public play() {
        if (this.pausedAt === undefined) {
            return;
        }
        this.starting = false;
        const position = this.pausedAt;
        const state = [...this.channelState(), ...this.setupEventsAt(position)];
        state.forEach((event) => this.playEarly(event));
        const lead = Math.min(MAX_LEAD_MS, Math.max(0, (state.length - LEAD_FREE_MESSAGES) / LEAD_MESSAGES_PER_MS));
        this.wallAtZero = Date.now() + lead - position;
        this.startedAt = position;
        this.pausedAt = undefined;
        this.heldNotesDue = true;
        this.active = true;
        this.schedule();
    }

    /** Jumps to a position without playing (play() continues there) */
    public seek(ms: number) {
        this.starting = false;
        this.active = false;
        this.clearTimer();
        this.pausedAt = Math.max(0, Math.min(this.durationMs, ms));
        this.moveTo(this.pausedAt);
        this.channelState().forEach((event) => this.playCallback(event));
    }

    public isPlaying() {
        return this.active;
    }

    public isPaused() {
        return this.pausedAt !== undefined;
    }

    /** Current song position in ms */
    public positionMs() {
        if (this.pausedAt !== undefined) {
            return this.pausedAt;
        }
        return Math.min(this.durationMs, Math.max(this.startedAt, Date.now() - this.wallAtZero));
    }

    public estimatePlayedFraction() {
        return this.durationMs > 0 ? this.positionMs() / this.durationMs : 0;
    }

    /** The next event is the first one at or after the position */
    private moveTo(position: number) {
        const index = this.events.findIndex((e) => e.ms >= position);
        this.nextIndex = index < 0 ? this.events.length : index;
        this.sentEarly = new WeakSet();
    }

    /** Everything but notes that is due right at the position (and not played yet) */
    private setupEventsAt(position: number) {
        const result: MidiEvent[] = [];
        for (let i = this.nextIndex; i < this.events.length && this.events[i].ms <= position + SCHEDULE_SLACK_MS; i++) {
            const event = this.events[i].event;
            if ('channel' in event && event.type !== 'noteOn' && event.type !== 'noteOff' && !this.sentEarly.has(event)) {
                result.push(event);
            }
        }
        return result;
    }

    /** Plays an event before its turn; it is left out when that comes */
    private playEarly(event: MidiEvent) {
        this.sentEarly.add(event);
        return this.playCallback(event);
    }

    /** The last program, controllers (not the channel mode messages) and pitch bend of every channel before `end` */
    private static channelStateIn(events: TimedEvent[], end: number, ignoresPedal: (channel: number) => boolean):
        ChannelState {
        const programs = new Map<number, MidiEvent>();
        const controllers = new Map<string, MidiEvent>();
        const bends = new Map<number, MidiEvent>();
        for (let i = 0; i < end; i++) {
            const event = events[i].event;
            if (event.type === 'programChange') {
                programs.set(event.channel, event);
            } else if (event.type === 'controller' && !isChannelMode(event) &&
                !(event.controllerType === SUSTAIN_CC && ignoresPedal(event.channel))) {
                controllers.set(`${event.channel}:${event.controllerType}`, event);
            } else if (event.type === 'pitchBend') {
                bends.set(event.channel, event);
            }
        }
        return {bends, controllers, programs};
    }

    /** The last program, controllers (not the channel mode messages) and pitch bend of every channel so far */
    private channelState() {
        const {programs, controllers, bends} = MidiPlayer.channelStateIn(this.events, this.nextIndex, () => false);
        // The panic before every jump and resume left the controllers at 0 (MidiProcessor_resetMidi): only the others
        // are sent. Not volume and pan (the UD3 has other start values), nor an RPN after an NRPN (which changes it)
        const changed = [...controllers.values()].filter((event) => event.type === 'controller' && (
            event.value !== 0 || event.controllerType === VOLUME_CC_KEY || event.controllerType === PAN_CC_KEY ||
            (RPN_CCS.includes(event.controllerType) &&
                NRPN_CCS.some((cc) => controllers.has(`${event.channel}:${cc}`)))
        ));
        return [...programs.values(), ...changed, ...bends.values()];
    }

    /**
     * The notes that sound at the position: note on for every one that is still held, with its note off right behind it
     * if only the sustain pedal holds it (the pedal's state was sent before)
     */
    private heldNotes(): MidiEvent[] {
        const held = MidiPlayer.heldNotesIn(this.events, this.nextIndex, this.ignoresPedal);
        return [...held.values()].flatMap(({on, off}) => off ? [on, off] : [on]);
    }

    /** The notes that sound before `end` (key "channel:note"), see heldNotes */
    private static heldNotesIn(events: TimedEvent[], end: number, ignoresPedal: (channel: number) => boolean) {
        const held = new Map<string, HeldNote>();
        const pedals = new Set<number>();
        for (let i = 0; i < end; i++) {
            const {ms, event} = events[i];
            if (event.type === 'noteOn' && event.velocity > 0) {
                held.set(`${event.channel}:${event.noteNumber}`, {ms, on: event});
            } else if (event.type === 'noteOff' || event.type === 'noteOn') {
                const key = `${event.channel}:${event.noteNumber}`;
                const note = held.get(key);
                if (note && pedals.has(event.channel) && !ignoresPedal(event.channel)) {
                    note.off = event;
                } else {
                    held.delete(key);
                }
            } else if (event.type === 'controller' && event.controllerType === SUSTAIN_CC) {
                if (event.value >= 64) {
                    pedals.add(event.channel);
                } else {
                    pedals.delete(event.channel);
                    held.forEach((note, key) => {
                        if (note.off && note.on.channel === event.channel) {
                            held.delete(key);
                        }
                    });
                }
            } else if (event.type === 'controller' && SILENCING_CCS.includes(event.controllerType)) {
                // The UD3 silences all channels
                held.clear();
            }
        }
        return held;
    }

    private schedule() {
        this.clearTimer();
        if (this.heldNotesDue) {
            this.timer = setTimeout(() => this.runDue(), Math.max(0, this.wallAtZero + this.startedAt - Date.now()));
            return;
        }
        if (this.nextIndex >= this.events.length) {
            this.timer = setTimeout(() => this.finish(), Math.max(0, this.durationMs - this.positionMs()));
            return;
        }
        const due = this.wallAtZero + this.events[this.nextIndex].ms;
        this.timer = setTimeout(() => this.runDue(), Math.max(0, due - Date.now()));
    }

    private runDue() {
        this.timer = undefined;
        if (this.heldNotesDue) {
            this.heldNotesDue = false;
            const due = this.wallAtZero + this.startedAt;
            this.heldNotes().forEach((event) => eventTime.run(due, () => this.playCallback(event)));
        }
        this.playDue(Date.now() - this.wallAtZero + SCHEDULE_SLACK_MS);
        if (this.active) {
            this.schedule();
        }
    }

    /** Plays the events up to song position `now` */
    private playDue(now: number) {
        while (this.active && this.nextIndex < this.events.length && this.events[this.nextIndex].ms <= now) {
            const next = this.events[this.nextIndex++];
            if (this.sentEarly.has(next.event)) {
                continue;
            }
            eventTime.run(this.wallAtZero + next.ms, () => this.playCallback(next.event));
        }
    }

    private finish() {
        this.timer = undefined;
        this.active = false;
        this.endCallback();
    }

    private clearTimer() {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
}
