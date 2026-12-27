import {MidiData} from "midi-file";

/*
 * The start of a track (MIDI channel): everything up to its first note. Program changes and glide times (CC 5) there
 * are the track's start values (the preset dropdown and the glide setting replace them, no mark on the lane); only
 * those after the first note are changes during the song. Per channel over all tracks of the file, as the lanes show
 * a channel; a channel without notes has only start values.
 */

/** Tick of the first note of every channel that has one */
export function firstNoteTicks(data: MidiData): Map<number, number> {
    const first = new Map<number, number>();
    for (const track of data.tracks) {
        let tick = 0;
        for (const event of track) {
            tick += event.deltaTime;
            if (event.type === 'noteOn' && event.velocity > 0 && !(tick >= (first.get(event.channel) ?? Infinity))) {
                first.set(event.channel, tick);
            }
        }
    }
    return first;
}

/** True if an event of the channel at this tick belongs to the track's start (at or before its first note) */
export function isTrackStart(firstNotes: Map<number, number>, channel: number, tick: number) {
    return tick <= (firstNotes.get(channel) ?? Infinity);
}

/** A channel's volume (CC 7) in the file, by the start rule above */
export interface ChannelVolumes {
    // Several tracks of the file use the channel: their volumes are ignored (one mixer track, one volume)
    shared: boolean;
    // How many different CC 7 values the file has for the channel
    distinct: number;
    // The volume at the start: the last CC 7 up to the first note; undefined if there is none there
    start?: number;
    // CC 7 after the first note that change the volume (a fade), in order: these play, scaled by the track's volume
    changes: Array<{tick: number, value: number}>;
}

/** The volumes (CC 7) of every channel of the file that has one */
export function channelVolumes(data: MidiData): Map<number, ChannelVolumes> {
    const firstNotes = firstNoteTicks(data);
    const tracksOf = new Map<number, Set<number>>();
    const events = new Map<number, Array<{tick: number, value: number}>>();
    data.tracks.forEach((track, index) => {
        let tick = 0;
        for (const event of track) {
            tick += event.deltaTime;
            if ('channel' in event) {
                tracksOf.set(event.channel, (tracksOf.get(event.channel) ?? new Set()).add(index));
            }
            if (event.type === 'controller' && event.controllerType === 7) {
                events.set(event.channel, [...events.get(event.channel) ?? [], {tick, value: event.value}]);
            }
        }
    });
    const result = new Map<number, ChannelVolumes>();
    for (const [channel, list] of events) {
        // Same tick: the later file track, as played
        list.sort((a, b) => a.tick - b.tick);
        const volumes: ChannelVolumes = {
            changes: [], distinct: new Set(list.map((e) => e.value)).size, shared: (tracksOf.get(channel)?.size ?? 0) > 1,
        };
        for (const event of list) {
            const last = volumes.changes[volumes.changes.length - 1]?.value ?? volumes.start ?? 127;
            if (isTrackStart(firstNotes, channel, event.tick)) {
                volumes.start = event.value;
            } else if (event.value !== last) {
                volumes.changes.push(event);
            }
        }
        result.set(channel, volumes);
    }
    return result;
}
