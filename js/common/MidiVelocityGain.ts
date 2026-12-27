/*
 * The UD3's fixed gain on MIDI note-on velocities (MIDI_VELOCITY_GAIN_NUM / _DEN in the firmware's MidiProcessor.h):
 * × 1.27, clipped at 127, so velocity 100 is full volume. The UD3 applies it (FEATURE_MIDI_VEL_GAIN), never Teslaterm:
 * coils get the velocities as they are. Here only to know what a coil makes of them.
 */

export const MIDI_VELOCITY_GAIN_NUM = 127;
export const MIDI_VELOCITY_GAIN_DEN = 100;
const MAX_VELOCITY = 127;

/** The velocity a UD3 with the gain plays (whole numbers, like the firmware; 0 stays 0 = note-off) */
export function withVelocityGain(velocity: number) {
    return Math.min(MAX_VELOCITY, Math.floor(velocity * MIDI_VELOCITY_GAIN_NUM / MIDI_VELOCITY_GAIN_DEN));
}

/** The velocity that a UD3 with the gain plays as the given one (at most 1 louder; never 0 for a sounding note) */
export function undoVelocityGain(velocity: number) {
    return Math.ceil(velocity * MIDI_VELOCITY_GAIN_DEN / MIDI_VELOCITY_GAIN_NUM);
}
