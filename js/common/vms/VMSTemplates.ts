import {AffectedValue, Block, BlockId, BlockMap, FullVMSData, KnownValue, MapOptions, Modulation, ModulationType,
    NoteOffBehavior} from "./VMS";
import {retimeBlock, STANDARD_PERIOD_MS} from "./VMSOperations";
import {fitRange} from "./VMSRanges";
import {MODULATION_INFO} from "./VMSUnits";

const constant = (value: number) => ({type: 'constant' as const, value});

function block(uid: BlockId, x: number, y: number, target: AffectedValue, modulation: Modulation, to: number,
               periodMS: number, extra: Partial<Block> = {}): Block {
    return {
        modulation,
        offBehavior: NoteOffBehavior.NORMAL,
        outputBlocks: [],
        periodMS,
        target,
        targetFactor: constant(to),
        uid,
        visualX: x,
        visualY: y,
        ...extra,
    };
}

const JUMP: Modulation = {type: ModulationType.step};

/**
 * A block that runs again and again, at the standard period: designed at another period, its rate is recalculated so
 * it changes the value the same way over time (VMSOperations.retimeBlock)
 */
function standard(designed: Block): Block {
    return retimeBlock(designed, STANDARD_PERIOD_MS).block;
}

export function makeDefaultOptions(startNote = 0, endNote = 127): MapOptions {
    return {
        enableDamper: false,
        enablePitchbend: true,
        enablePortamento: false,
        enableStereo: true,
        enableVolume: true,
        endNote,
        noteFrequency: {type: 'offset', midiNotes: 0},
        startNote,
        volumeScale: 1,
    };
}

/**
 * The envelope the UD3 uses when a program has no map (VMSDefaults.c): volume jumps to 100 %, stays there while the key
 * is held, and jumps to 0 when it is released. A plain square wave.
 */
export function plainEnvelope(firstId: BlockId, x = 0, y = 0): Block[] {
    return [
        block(firstId, x, y, KnownValue.volume, JUMP, 1, 1, {outputBlocks: [firstId + 1], offBlock: firstId + 2}),
        // Sustain: sets the volume again every 5 ms (the standard period, like the UD3's own default)
        block(firstId + 1, x + 240, y, KnownValue.volume, JUMP, 1, STANDARD_PERIOD_MS,
            {offBlock: firstId + 2, persistent: true}),
        block(firstId + 2, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1,
            {offBehavior: NoteOffBehavior.INVERTED}),
    ];
}

/** Read-only map that ships with Teslaterm */
export function builtInDefaultMap(): FullVMSData {
    return [{
        maps: [{blocks: plainEnvelope(1), options: makeDefaultOptions(), startBlock: 1}],
        name: 'Plain (UD3 built-in)',
    }];
}

/**
 * Where an entry of the editor's Add menu is: "Block" (one block of each type), "Templates" (small ready-made sounds)
 * or "Templates > Examples" (larger examples, here: the burst length)
 */
export type TemplateGroup = 'block' | 'template' | 'example';

export interface Template {
    name: string;
    // Hover hint in the Add menu: one short sentence
    help: string;
    group: TemplateGroup;
    // Bootstrap icon of a block entry (the block type's icon)
    icon?: string;
    // Blocks with IDs from firstId on, the first one is the entry
    make: (firstId: BlockId, x: number, y: number) => Block[];
}

/** One block of a type, named and drawn like the type (MODULATION_INFO) */
function blockEntry(type: ModulationType, help: string, make: Template['make']): Template {
    return {group: 'block', help, icon: MODULATION_INFO[type].icon, make, name: MODULATION_INFO[type].name};
}

export const TEMPLATES: Template[] = [
    // Blocks: one of each type, set up so it does something sensible right away
    blockEntry(ModulationType.step, 'Sets a value at once, e.g. turns the volume on.',
        (id, x, y) => [block(id, x, y, KnownValue.volume, JUMP, 1, 1)]),
    blockEntry(ModulationType.exp, 'Changes a value fast at first, then slower: a natural fade.',
        (id, x, y) => [block(id, x, y, KnownValue.volume, {growthFactor: constant(0.95), type: ModulationType.exp}, 0,
            STANDARD_PERIOD_MS)]),
    blockEntry(ModulationType.exp_inverse, 'Glides a value up to its target, slowing down near it.',
        (id, x, y) => [block(id, x, y, KnownValue.volume,
            {growthFactor: constant(0.9), type: ModulationType.exp_inverse}, 1, STANDARD_PERIOD_MS)]),
    blockEntry(ModulationType.linear, 'Changes a value at an even speed.',
        // 0 to 100 % in 100 ms
        (id, x, y) => [block(id, x, y, KnownValue.volume, {slope: constant(0.05), type: ModulationType.linear}, 1,
            STANDARD_PERIOD_MS)]),
    blockEntry(ModulationType.sine, 'Swings a value up and down while the key is held (vibrato, tremolo).',
        // Frequency ±2 % at about 6 Hz (designed as 31 steps every 10 ms)
        (id, x, y) => [standard(block(id, x, y, KnownValue.frequency, {
            offset: constant(1), scale: constant(0.02), timeIncrement: constant(31), type: ModulationType.sine,
        }, 1, 10))]),
    blockEntry(ModulationType.delay, 'Waits, then starts the blocks connected to it.',
        // Changes nothing itself: put it in front of a block to start that one later
        (id, x, y) => [block(id, x, y, KnownValue.volume, {type: ModulationType.delay}, 0, 100)]),
    {
        group: 'template',
        help: 'Volume rises, falls to a level and fades out after the key is released.',
        // A linear attack (0 to 100 % in 40 ms; designed as +5 % every 2 ms)
        make: (id, x, y) => [
            standard(block(id, x, y, KnownValue.volume, {slope: constant(0.05), type: ModulationType.linear}, 1, 2,
                {offBlock: id + 3, outputBlocks: [id + 1]})),
            standard(block(id + 1, x + 240, y, KnownValue.volume,
                {growthFactor: constant(0.95), type: ModulationType.exp}, 0.6, 5,
                {offBlock: id + 3, outputBlocks: [id + 2]})),
            block(id + 2, x + 480, y, KnownValue.volume, JUMP, 0.6, STANDARD_PERIOD_MS,
                {offBlock: id + 3, persistent: true}),
            standard(block(id + 3, x + 240, y + 150, KnownValue.volume,
                {growthFactor: constant(0.85), type: ModulationType.exp}, 0, 5,
                {offBehavior: NoteOffBehavior.INVERTED})),
        ],
        name: 'Attack · decay · release',
    },
    {
        group: 'template',
        help: 'Full volume, the pitch wobbles a little (about 6 Hz) while the key is held.',
        // Notes start at 0 % volume, so the first block turns the volume on
        make: (id, x, y) => [
            block(id, x, y, KnownValue.volume, JUMP, 1, 1, {offBlock: id + 2, outputBlocks: [id + 1]}),
            // Designed as 31 steps every 10 ms
            standard(block(id + 1, x + 240, y, KnownValue.frequency, {
                offset: constant(1), scale: constant(0.02), timeIncrement: constant(31), type: ModulationType.sine,
            }, 1, 10, {offBlock: id + 2})),
            block(id + 2, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1, {offBehavior: NoteOffBehavior.INVERTED}),
        ],
        name: 'Vibrato',
    },
    {
        group: 'template',
        help: 'Starts loud and fades out like a plucked string.',
        make: (id, x, y) => [
            block(id, x, y, KnownValue.volume, JUMP, 1, 1, {offBlock: id + 2, outputBlocks: [id + 1]}),
            // Designed as ×0.93 every 10 ms
            standard(block(id + 1, x + 240, y, KnownValue.volume,
                {growthFactor: constant(0.93), type: ModulationType.exp}, 0, 10, {offBlock: id + 2})),
            block(id + 2, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1, {offBehavior: NoteOffBehavior.INVERTED}),
        ],
        name: 'Pluck',
    },
    // Burst length (needs UD3 firmware with vms_burst): set before the volume, notes start silent
    {
        // Sets the burst length to 1, then turns the volume up. Best in a note range with a fixed frequency (e.g. a
        // drum), because the pulse length follows the pitch. Older firmware plays a continuous tone
        group: 'example',
        help: 'One pulse per key press (needs a current UD3 firmware).',
        make: (id, x, y) => [
            block(id, x, y, KnownValue.burstLength, JUMP, 1, 1, {offBlock: id + 2, outputBlocks: [id + 1]}),
            block(id + 1, x + 240, y, KnownValue.volume, JUMP, 1, STANDARD_PERIOD_MS,
                {offBlock: id + 2, persistent: true}),
            block(id + 2, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1, {offBehavior: NoteOffBehavior.INVERTED}),
        ],
        name: 'Single click',
    },
    {
        // 5 pulses, then quiet, again every 500 ms (120 BPM): a Delay of 500 ms and a Jump that sets the burst length
        // again (which starts a new burst) run in a loop. Set the Delay to your beat
        group: 'example',
        help: '5 pulses every 500 ms while the key is held (needs a current UD3 firmware).',
        // A loop, not a sustain Jump with a period of 500 ms: a sustain block notices the key release only when it
        // runs, so the bursts would go on for up to 500 ms after the release. A Delay checks every ms
        make: (id, x, y) => [
            block(id, x, y, KnownValue.burstLength, JUMP, 5, 1, {offBlock: id + 4, outputBlocks: [id + 1]}),
            block(id + 1, x + 240, y, KnownValue.volume, JUMP, 1, 1, {offBlock: id + 4, outputBlocks: [id + 2]}),
            // The first burst started above: the next one after a beat
            block(id + 2, x + 480, y, KnownValue.volume, {type: ModulationType.delay}, 0, 500,
                {offBlock: id + 4, outputBlocks: [id + 3]}),
            block(id + 3, x + 720, y, KnownValue.burstLength, JUMP, 5, 1, {offBlock: id + 4, outputBlocks: [id + 2]}),
            block(id + 4, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1, {offBehavior: NoteOffBehavior.INVERTED}),
        ],
        name: '5 pulses every beat',
    },
    {
        // The number of pulses comes from MIDI controller 102: 1 pulse at CC 0 up to 16 at CC 127, read at each key
        // press
        group: 'example',
        help: '1 to 16 pulses per key press, set with MIDI controller 102 (needs a current UD3 firmware).',
        make: (id, x, y) => {
            // 1 to 16 pulses (×1,000,000 in the firmware), in the 12-bit range format
            const {rangeStart, rangeEnd, rangeScale} = fitRange(1e6, 16e6);
            return [
                block(id, x, y, KnownValue.burstLength, JUMP, 0, 1, {
                    offBlock: id + 2, outputBlocks: [id + 1],
                    targetFactor: {rangeEnd, rangeScale, rangeStart, type: 'value', value: KnownValue.CC_102},
                }),
                block(id + 1, x + 240, y, KnownValue.volume, JUMP, 1, STANDARD_PERIOD_MS,
                    {offBlock: id + 2, persistent: true}),
                block(id + 2, x + 240, y + 150, KnownValue.volume, JUMP, 0, 1,
                    {offBehavior: NoteOffBehavior.INVERTED}),
            ];
        },
        name: 'Roll from CC',
    },
];

export function makeRange(firstId: BlockId, startNote: number, endNote: number): BlockMap {
    return {blocks: plainEnvelope(firstId), options: makeDefaultOptions(startNote, endNote), startBlock: firstId};
}
