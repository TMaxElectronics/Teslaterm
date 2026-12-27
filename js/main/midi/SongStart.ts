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
