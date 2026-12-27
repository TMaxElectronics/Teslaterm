import {MidiData} from "midi-file";
import {NOTE_FIELDS, SongTimeline} from "../../common/SongTimeline";
import {GLIDE_CC_KEY} from "../../common/Glide";
import {hasControllerBar} from "../../common/ControllerNames";
import {channelVolumes, firstNoteTicks, isTrackStart} from "./SongStart";

const DEFAULT_US_PER_QUARTER = 500_000;

const SUSTAIN_CC = 64;
const ALL_SOUND_OFF_CC = 120;
const RESET_CONTROLLERS_CC = 121;
const ALL_NOTES_OFF_CC = 123;
// The UD3 counts the pedal as down from this value (MidiProcessor / VMS.c: >= 0x40)
const PEDAL_DOWN = 64;

// A note-off or pedal event in playing order (MidiPlayer: by tick, then track, then position in the track)
interface PedalItem {
    tick: number;
    track: number;
    index: number;
    channel: number;
    // A note that ended here (its group: startMs, durationMs, note, velocity, sustain ms); else a controller
    group?: number[];
    cc?: number;
    value?: number;
}

interface TempoSegment {
    tick: number;
    usPerQuarter: number;
    // Time at the start of the segment
    ms: number;
}

/** Converts between ticks, milliseconds and bars of a MIDI file, following all tempo and time signature changes */
export class TempoMap {
    public readonly ticksPerQuarter: number;
    public readonly endTick: number;
    // First note-on, e.g. to skip silence at the start
    public readonly firstNoteTick: number;
    private readonly segments: TempoSegment[] = [];
    private readonly signatures: Array<{tick: number, numerator: number, denominator: number}> = [];

    public constructor(data: MidiData) {
        this.ticksPerQuarter = data.header.ticksPerBeat || 120;
        const tempoChanges: Array<{tick: number, usPerQuarter: number}> = [];
        let endTick = 0;
        let firstNote = Infinity;
        for (const track of data.tracks) {
            let tick = 0;
            for (const event of track) {
                tick += event.deltaTime;
                if (event.type === 'setTempo') {
                    tempoChanges.push({tick, usPerQuarter: event.microsecondsPerBeat});
                } else if (event.type === 'timeSignature') {
                    this.signatures.push({denominator: event.denominator, numerator: event.numerator, tick});
                } else if (event.type === 'noteOn' && event.velocity > 0) {
                    firstNote = Math.min(firstNote, tick);
                }
            }
            endTick = Math.max(endTick, tick);
        }
        this.endTick = endTick;
        this.firstNoteTick = Number.isFinite(firstNote) ? firstNote : 0;
        tempoChanges.sort((a, b) => a.tick - b.tick);
        this.signatures.sort((a, b) => a.tick - b.tick);
        let current: TempoSegment = {ms: 0, tick: 0, usPerQuarter: DEFAULT_US_PER_QUARTER};
        this.segments.push(current);
        for (const change of tempoChanges) {
            const ms = this.segmentMs(current, change.tick);
            if (change.tick === current.tick) {
                current.usPerQuarter = change.usPerQuarter;
            } else {
                current = {ms, tick: change.tick, usPerQuarter: change.usPerQuarter};
                this.segments.push(current);
            }
        }
    }

    public get durationMs() {
        return this.tickToMs(this.endTick);
    }

    public tickToMs(tick: number) {
        return this.segmentMs(this.segmentAt((s) => s.tick <= tick), tick);
    }

    public msToTick(ms: number) {
        const segment = this.segmentAt((s) => s.ms <= ms);
        return segment.tick + (ms - segment.ms) * 1000 * this.ticksPerQuarter / segment.usPerQuarter;
    }

    /** Bar starts in ticks (4/4 unless the file says otherwise) */
    public barTicks(): number[] {
        const bars: number[] = [];
        let tick = 0;
        let signatureIndex = 0;
        let signature = {denominator: 4, numerator: 4};
        // A file that ends exactly on a bar line doesn't get an extra empty bar
        while (tick < Math.max(1, this.endTick) && bars.length < 100_000) {
            while (signatureIndex < this.signatures.length && this.signatures[signatureIndex].tick <= tick) {
                signature = this.signatures[signatureIndex++];
            }
            bars.push(tick);
            tick += Math.max(1, signature.numerator * this.ticksPerQuarter * 4 / signature.denominator);
        }
        return bars;
    }

    /** Everything the track view and the transport need, in ms */
    public buildTimeline(data: MidiData): SongTimeline {
        // Per channel the notes as groups (startMs, durationMs, note, velocity, sustain ms), sorted and split up below
        const groupsByChannel: {[channel: number]: number[][]} = {};
        // Note-offs and pedal events of all tracks, for the time the sustain pedal holds each note
        const pedalItems: PedalItem[] = [];
        data.tracks.forEach((track, trackIndex) => {
            let tick = 0;
            // Started notes per channel and note number (a note can be started again before it ends)
            const open = new Map<number, Array<{tick: number, velocity: number}>>();
            const end = (channel: number, note: number, endTick: number, index: number) => {
                const started = open.get(channel * 128 + note)?.shift();
                if (started) {
                    const startMs = this.tickToMs(started.tick);
                    const group = [startMs, this.tickToMs(endTick) - startMs, note, started.velocity, 0];
                    (groupsByChannel[channel] ||= []).push(group);
                    pedalItems.push({channel, group, index, tick: endTick, track: trackIndex});
                }
            };
            track.forEach((event, index) => {
                tick += event.deltaTime;
                if (event.type === 'noteOn' && event.velocity > 0) {
                    const key = event.channel * 128 + event.noteNumber;
                    if (!open.has(key)) {
                        open.set(key, []);
                    }
                    open.get(key).push({tick, velocity: event.velocity});
                } else if (event.type === 'noteOff' || event.type === 'noteOn') {
                    end(event.channel, event.noteNumber, tick, index);
                } else if (event.type === 'controller' && (event.controllerType === SUSTAIN_CC ||
                    event.controllerType === ALL_SOUND_OFF_CC || event.controllerType === RESET_CONTROLLERS_CC ||
                    event.controllerType === ALL_NOTES_OFF_CC)) {
                    pedalItems.push({channel: event.channel, cc: event.controllerType, index, tick, track: trackIndex,
                        value: event.value});
                }
            });
            // Notes that never end last until the end of the track
            for (const [key, list] of open) {
                list.forEach(() => end(Math.floor(key / 128), key % 128, tick, track.length));
            }
        });
        this.addSustains(pedalItems);
        // Program changes after the start (after the track's first note: before it they are its start program)
        const firstNotes = firstNoteTicks(data);
        const programs: {[channel: number]: Array<{ms: number, program: number}>} = {};
        for (const track of data.tracks) {
            let tick = 0;
            for (const event of track) {
                tick += event.deltaTime;
                if (event.type === 'programChange' && !isTrackStart(firstNotes, event.channel, tick)) {
                    (programs[event.channel] ||= []).push({ms: this.tickToMs(tick), program: event.programNumber});
                }
            }
        }
        Object.values(programs).forEach((list) => list.sort((a, b) => a.ms - b.ms));
        // Glide time changes (CC 5) after the start, like the program changes
        const glides: {[channel: number]: Array<{ms: number, value: number}>} = {};
        for (const track of data.tracks) {
            let tick = 0;
            for (const event of track) {
                tick += event.deltaTime;
                if (event.type === 'controller' && event.controllerType === GLIDE_CC_KEY &&
                    !isTrackStart(firstNotes, event.channel, tick)) {
                    (glides[event.channel] ||= []).push({ms: this.tickToMs(tick), value: event.value});
                }
            }
        }
        Object.values(glides).forEach((list) => list.sort((a, b) => a.ms - b.ms));
        // Pan changes (CC 10): only channels whose pan really changes during the song
        const allPans: {[channel: number]: Array<{ms: number, pan: number}>} = {};
        for (const track of data.tracks) {
            let tick = 0;
            for (const event of track) {
                tick += event.deltaTime;
                if (event.type === 'controller' && event.controllerType === 10) {
                    (allPans[event.channel] ||= []).push({ms: this.tickToMs(tick), pan: event.value});
                }
            }
        }
        const pans: {[channel: number]: Array<{ms: number, pan: number}>} = {};
        for (const [channel, list] of Object.entries(allPans)) {
            list.sort((a, b) => a.ms - b.ms);
            // Repeated values don't change anything
            const changes = list.filter((p, i) => i === 0 || p.pan !== list[i - 1].pan);
            if (changes.length > 1) {
                pans[Number(channel)] = changes;
            }
        }
        // Other controllers that change during the song (bars under the notes), like the pan
        const allCcs: {[key: number]: Array<{ms: number, value: number}>} = {};
        for (const track of data.tracks) {
            let tick = 0;
            for (const event of track) {
                tick += event.deltaTime;
                if (event.type === 'controller' && hasControllerBar(event.controllerType)) {
                    (allCcs[event.controllerType * 16 + event.channel] ||= [])
                        .push({ms: this.tickToMs(tick), value: event.value});
                }
            }
        }
        const ccs: {[cc: number]: {[channel: number]: Array<{ms: number, value: number}>}} = {};
        for (const [key, list] of Object.entries(allCcs)) {
            list.sort((a, b) => a.ms - b.ms);
            const changes = list.filter((p, i) => i === 0 || p.value !== list[i - 1].value);
            if (changes.length > 0) {
                (ccs[Math.floor(Number(key) / 16)] ||= {})[Number(key) % 16] = changes;
            }
        }
        const trackCounts: {[channel: number]: number} = {};
        for (const track of data.tracks) {
            const channels = new Set<number>();
            track.forEach((e) => 'channel' in e && channels.add(e.channel));
            channels.forEach((c) => trackCounts[c] = (trackCounts[c] ?? 0) + 1);
        }
        // Volume changes (CC 7) of tracks that fade (a channel of their own, changes after the first note)
        const volumes: {[channel: number]: Array<{ms: number, value: number}>} = {};
        const sharedVolumes: number[] = [];
        for (const [channel, list] of channelVolumes(data)) {
            if (list.shared && list.distinct > 1 && firstNotes.has(channel)) {
                sharedVolumes.push(channel);
            }
            if (!list.shared && list.changes.length > 0) {
                volumes[channel] = [{ms: 0, value: list.start ?? 127},
                    ...list.changes.map((c) => ({ms: this.tickToMs(c.tick), value: c.value}))];
            }
        }
        // Sorted by start time; the sustain time goes into its own list (only channels with a held note)
        const notes: {[channel: number]: number[]} = {};
        const sustains: {[channel: number]: number[]} = {};
        for (const [channel, groups] of Object.entries(groupsByChannel)) {
            groups.sort((a, b) => a[0] - b[0]);
            const list: number[] = [];
            for (const group of groups) {
                for (let i = 0; i < NOTE_FIELDS; i++) {
                    list.push(group[i]);
                }
            }
            notes[Number(channel)] = list;
            if (groups.some((g) => g[NOTE_FIELDS] > 0)) {
                sustains[Number(channel)] = groups.map((g) => g[NOTE_FIELDS]);
            }
        }
        return {
            bars: this.barTicks().map((t) => this.tickToMs(t)),
            ccs,
            durationMs: this.durationMs,
            glides,
            notes,
            pans,
            programs,
            sharedVolumes,
            sustains,
            trackCounts,
            volumes,
            tempos: this.segments.map((s) => ({bpm: 60_000_000 / s.usPerQuarter, ms: s.ms})),
        };
    }

    /**
     * How long the sustain pedal holds each note after its note-off, as the UD3 plays it (common/vms: a released voice
     * keeps sounding while CC 64 >= 64 on its channel, VMS.c; the pedal coming up releases it). A note-off while the
     * pedal is down holds the note until the pedal comes up, CC 121 on the channel (pedal reset,
     * MidiProcessor_resetControllers), CC 120 / 123 on any channel (MidiProcessor_resetMidi: every voice off) or the end
     * of the song. Striking the same note again doesn't end it (the new note takes another voice, VMSW_getNextVoice).
     * Writes the time into the groups' sustain field.
     */
    private addSustains(items: PedalItem[]) {
        items.sort((a, b) => a.tick - b.tick || a.track - b.track || a.index - b.index);
        const pedalDown: boolean[] = new Array(16).fill(false);
        const held: number[][][] = Array.from({length: 16}, () => []);
        const release = (channel: number, ms: number) => {
            for (const group of held[channel]) {
                group[NOTE_FIELDS] = Math.max(0, ms - (group[0] + group[1]));
            }
            held[channel] = [];
        };
        for (const item of items) {
            const channel = item.channel & 15;
            if (item.group) {
                if (pedalDown[channel]) {
                    held[channel].push(item.group);
                }
                continue;
            }
            const ms = this.tickToMs(item.tick);
            if (item.cc === SUSTAIN_CC) {
                const down = item.value >= PEDAL_DOWN;
                if (pedalDown[channel] && !down) {
                    release(channel, ms);
                }
                pedalDown[channel] = down;
            } else if (item.cc === RESET_CONTROLLERS_CC) {
                release(channel, ms);
                pedalDown[channel] = false;
            } else {
                // All sound / notes off: every channel (the UD3 resets all of them)
                for (let c = 0; c < 16; c++) {
                    release(c, ms);
                    pedalDown[c] = false;
                }
            }
        }
        for (let c = 0; c < 16; c++) {
            release(c, this.durationMs);
        }
    }

    private segmentMs(segment: TempoSegment, tick: number) {
        return segment.ms + (tick - segment.tick) * segment.usPerQuarter / this.ticksPerQuarter / 1000;
    }

    /** The last segment matching (segments are sorted, so the matches form a prefix) */
    private segmentAt(matches: (s: TempoSegment) => boolean) {
        let low = 0;
        let high = this.segments.length - 1;
        while (low < high) {
            const mid = (low + high + 1) >> 1;
            if (matches(this.segments[mid])) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        return this.segments[low];
    }
}
