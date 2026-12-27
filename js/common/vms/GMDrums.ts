import {MapOptions, Program} from "./VMS";
import {noteName} from "./VMSUnits";

/** General MIDI percussion (channel 10): note number -> drum, notes 35 to 81 */
export const GM_DRUMS: ReadonlyMap<number, string> = new Map([
    [35, 'Acoustic Bass Drum'], [36, 'Bass Drum 1'], [37, 'Side Stick'], [38, 'Acoustic Snare'], [39, 'Hand Clap'],
    [40, 'Electric Snare'], [41, 'Low Floor Tom'], [42, 'Closed Hi-Hat'], [43, 'High Floor Tom'], [44, 'Pedal Hi-Hat'],
    [45, 'Low Tom'], [46, 'Open Hi-Hat'], [47, 'Low-Mid Tom'], [48, 'Hi-Mid Tom'], [49, 'Crash Cymbal 1'],
    [50, 'High Tom'], [51, 'Ride Cymbal 1'], [52, 'Chinese Cymbal'], [53, 'Ride Bell'], [54, 'Tambourine'],
    [55, 'Splash Cymbal'], [56, 'Cowbell'], [57, 'Crash Cymbal 2'], [58, 'Vibraslap'], [59, 'Ride Cymbal 2'],
    [60, 'Hi Bongo'], [61, 'Low Bongo'], [62, 'Mute Hi Conga'], [63, 'Open Hi Conga'], [64, 'Low Conga'],
    [65, 'High Timbale'], [66, 'Low Timbale'], [67, 'High Agogo'], [68, 'Low Agogo'], [69, 'Cabasa'], [70, 'Maracas'],
    [71, 'Short Whistle'], [72, 'Long Whistle'], [73, 'Short Guiro'], [74, 'Long Guiro'], [75, 'Claves'],
    [76, 'Hi Wood Block'], [77, 'Low Wood Block'], [78, 'Mute Cuica'], [79, 'Open Cuica'], [80, 'Mute Triangle'],
    [81, 'Open Triangle'],
]);

/** "36 Bass Drum 1"; a note outside the list as its number and name ("90 F#6") */
export function drumLabel(note: number) {
    const drum = GM_DRUMS.get(note);
    return drum ? `${note} ${drum}` : `${note} ${noteName(note)}`;
}

/** The notes of a drum map's range in words: "36 Bass Drum 1", or "35 Acoustic Bass Drum – 36 Bass Drum 1" */
export function drumRangeText(options: Pick<MapOptions, 'startNote' | 'endNote'>) {
    return options.startNote === options.endNote ? drumLabel(options.startNote) :
        `${drumLabel(options.startNote)} – ${drumLabel(options.endNote)}`;
}

/**
 * A program marked as drum map: its ranges carry the mark (MapOptions.drumMap, on the coil a spare bit of the range's
 * flags). One marked range is enough, so a range added by an older Teslaterm doesn't take the mark away
 */
export function isDrumProgram(program: Program) {
    return program.maps.some((m) => !!m.options.drumMap);
}
