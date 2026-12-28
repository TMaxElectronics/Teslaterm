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
    public readonly tempo: TempoMap;
    private events: TimedEvent[];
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
     * The loaded file was edited while this player plays it, and only values changed (e.g. the program of a program
     * change): the edited events are played from now on, at the same position. False (nothing changed) if any event
     * was added, removed or moved: then the edit has to wait until the song is stopped.
     */
    public adoptData(data: MidiData): boolean {
        const events = MidiPlayer.timedEvents(data, this.tempo);
        if (events.length !== this.events.length ||
            events.some((e, i) => e.ms !== this.events[i].ms || e.event.type !== this.events[i].event.type)) {
            return false;
        }
        this.events = events;
        return true;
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
        await Promise.all(this.setupEventsAt(this.pausedAt).filter(isChannelMode).map((event) => this.playEarly(event)));
    }

    public stop() {
        this.active = false;
        this.clearTimer();
        this.pausedAt = undefined;
    }

    public pause() {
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

    /** The last program, controllers (not the channel mode messages) and pitch bend of every channel so far */
    private channelState() {
        const programs = new Map<number, MidiEvent>();
        const controllers = new Map<string, MidiEvent>();
        const bends = new Map<number, MidiEvent>();
        for (const {event} of this.events.slice(0, this.nextIndex)) {
            if (event.type === 'programChange') {
                programs.set(event.channel, event);
            } else if (event.type === 'controller' && !isChannelMode(event)) {
                controllers.set(`${event.channel}:${event.controllerType}`, event);
            } else if (event.type === 'pitchBend') {
                bends.set(event.channel, event);
            }
        }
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
        const held = new Map<string, {on: MidiEvent, off?: MidiEvent}>();
        const pedals = new Set<number>();
        for (const {event} of this.events.slice(0, this.nextIndex)) {
            if (event.type === 'noteOn' && event.velocity > 0) {
                held.set(`${event.channel}:${event.noteNumber}`, {on: event});
            } else if (event.type === 'noteOff' || event.type === 'noteOn') {
                const key = `${event.channel}:${event.noteNumber}`;
                const note = held.get(key);
                if (note && pedals.has(event.channel) && !this.ignoresPedal(event.channel)) {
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
                        if (note.off && 'channel' in note.on && note.on.channel === event.channel) {
                            held.delete(key);
                        }
                    });
                }
            } else if (event.type === 'controller' && SILENCING_CCS.includes(event.controllerType)) {
                // The UD3 silences all channels
                held.clear();
            }
        }
        return [...held.values()].flatMap(({on, off}) => off ? [on, off] : [on]);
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
        const now = Date.now() - this.wallAtZero + SCHEDULE_SLACK_MS;
        while (this.active && this.nextIndex < this.events.length && this.events[this.nextIndex].ms <= now) {
            const next = this.events[this.nextIndex++];
            if (this.sentEarly.has(next.event)) {
                continue;
            }
            eventTime.run(this.wallAtZero + next.ms, () => this.playCallback(next.event));
        }
        if (this.active) {
            this.schedule();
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
