/** MIDI controllers (CC) for the bars under the note lanes: names, which ones are switches, which ones get a bar */

export const PAN_CC = 10;
export const VOLUME_CC = 7;
export const GLIDE_CC = 5;

// The standard MIDI names (General MIDI / MIDI 1.0) of the controllers that have one
const NAMES: {[cc: number]: string} = {
    1: 'Modulation', 2: 'Breath', 4: 'Foot', 5: 'Glide time', 7: 'Volume', 8: 'Balance', 10: 'Pan', 11: 'Expression',
    12: 'Effect 1', 13: 'Effect 2', 64: 'Sustain pedal', 65: 'Portamento on/off', 66: 'Sostenuto', 67: 'Soft pedal',
    68: 'Legato', 69: 'Hold 2', 71: 'Resonance', 72: 'Release time', 73: 'Attack time', 74: 'Brightness',
    84: 'Portamento control', 91: 'Reverb', 92: 'Tremolo', 93: 'Chorus', 94: 'Detune', 95: 'Phaser',
};

/** "Pan", "Volume", "Glide time", "CC 1 Modulation", "CC 102" */
export function controllerLabel(cc: number) {
    if (cc === PAN_CC || cc === VOLUME_CC || cc === GLIDE_CC) {
        return NAMES[cc];
    }
    return NAMES[cc] ? `CC ${cc} ${NAMES[cc]}` : `CC ${cc}`;
}

/** controllerLabel inside a sentence: "pan", "volume", "glide time", "CC 1 Modulation" */
export function controllerText(cc: number) {
    return cc === PAN_CC || cc === VOLUME_CC || cc === GLIDE_CC ? NAMES[cc].toLowerCase() : controllerLabel(cc);
}

/** Short label left of the bar */
export function controllerTag(cc: number) {
    return cc === PAN_CC ? 'PAN' : cc === VOLUME_CC ? 'VOL' : `CC${cc}`;
}

/** On/off controllers (pedals): below 64 off, from 64 on */
export function isSwitchController(cc: number) {
    return cc >= 64 && cc <= 69;
}

/**
 * Controllers that get a bar of their own when the song changes them: not volume and pan (bars of their own), not
 * bank select, data entry and (N)RPN numbers (parts of other messages), not the channel mode messages (120..127)
 */
export function hasControllerBar(cc: number) {
    return cc !== VOLUME_CC && cc !== PAN_CC && cc !== 0 && cc !== 32 && cc !== 6 && cc !== 38 &&
        !(cc >= 96 && cc <= 101) && cc < 120;
}
