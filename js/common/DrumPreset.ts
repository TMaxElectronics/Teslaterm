/**
 * The VMS preset Teslaterm gives MIDI channel 10 (drums) when it picks presets itself ("Set all to preset 1"): the
 * first one marked as drum map in the editor (drumPrograms: their indices, GMDrums.isDrumProgram), else by name, for
 * files without marks: the one named "Drum Map" (case and spaces around it ignored), else the first whose name contains
 * "drum map", else the first whose name contains "drum" (e.g. "Synth Drum"). -1: none.
 */
export function drumPresetIndex(names: string[], drumPrograms?: number[]) {
    const marked = (drumPrograms ?? []).filter((i) => i >= 0 && i < names.length);
    if (marked.length > 0) {
        return Math.min(...marked);
    }
    const lower = names.map((name) => name.trim().toLowerCase());
    const exact = lower.indexOf('drum map');
    if (exact >= 0) {
        return exact;
    }
    const containsMap = lower.findIndex((name) => name.includes('drum map'));
    return containsMap >= 0 ? containsMap : lower.findIndex((name) => name.includes('drum'));
}
