import {
    AffectedValue,
    Block,
    ConstantOrValue,
    FullVMSData,
    KnownValue,
    Modulation,
    ModulationType,
    RANGE_SCALE_FACTORS,
    RangeScale,
} from "./VMS";
import {changesValue} from "./VMSDelays";
import {isMidiCC} from "./VMSUnits";

/*
 * Range-mapped variables (VMS.h RangeParameters): the firmware maps the source onto rangeStart..rangeEnd (12-bit signed
 * whole numbers) and multiplies the result by the range scale (×1, ×1000 or ×10000). Older firmware has no scale: it
 * uses the mapped number as it is, so at most 2047 firmware units.
 */

export const RANGE_MIN = -2048;
export const RANGE_MAX = 2047;
const SCALES: RangeScale[] = [0, 1, 2];

type VariableRef = Extract<ConstantOrValue, {type: 'value'}>;

/** Does the firmware map this variable onto its range (and apply the range scale)? */
export function isMappedVariable(value: VariableRef) {
    if (value.value >= KnownValue.circ1 && value.value <= KnownValue.circ4) {
        return value.rangeStart !== value.rangeEnd;
    }
    return value.value === KnownValue.freqCurrent || isMidiCC(value.value);
}

export function rangeFactor(value: VariableRef) {
    return RANGE_SCALE_FACTORS[value.rangeScale ?? 0] ?? 1;
}

export interface FittedRange {
    rangeStart: number;
    rangeEnd: number;
    rangeScale: RangeScale;
    // The ends didn't fit even with the biggest scale and were cut to its limits
    clamped: boolean;
}

/**
 * Range start and end for these ends in firmware units: the smallest scale (best resolution) at which both fit into
 * the 12-bit fields; if none does, the biggest one with the ends cut to its limits.
 */
export function fitRange(rawStart: number, rawEnd: number): FittedRange {
    for (const scale of SCALES) {
        const factor = RANGE_SCALE_FACTORS[scale];
        const start = Math.round(rawStart / factor);
        const end = Math.round(rawEnd / factor);
        if (start >= RANGE_MIN && start <= RANGE_MAX && end >= RANGE_MIN && end <= RANGE_MAX) {
            return {clamped: false, rangeEnd: end, rangeScale: scale, rangeStart: start};
        }
    }
    const factor = RANGE_SCALE_FACTORS[2];
    const clamp = (v: number) => Math.max(RANGE_MIN, Math.min(RANGE_MAX, Math.round(v / factor)));
    return {clamped: true, rangeEnd: clamp(rawEnd), rangeScale: 2, rangeStart: clamp(rawStart)};
}

/** The same variable for firmware without the range scale: ends multiplied out and cut to ±2047 */
function toUnscaled(value: VariableRef): {value: VariableRef, cut: boolean} {
    if (!value.rangeScale) {
        return {cut: false, value};
    }
    const {rangeScale, ...rest} = value;
    if (!isMappedVariable(value)) {
        // Used as it is: the firmware ignores the range scale anyway
        return {cut: false, value: rest};
    }
    const factor = RANGE_SCALE_FACTORS[rangeScale];
    const convert = (v: number) => Math.max(RANGE_MIN, Math.min(RANGE_MAX, v * factor));
    let rangeStart = convert(value.rangeStart);
    const rangeEnd = convert(value.rangeEnd);
    if (rangeStart === rangeEnd && value.value >= KnownValue.circ1 && value.value <= KnownValue.circ4) {
        // Both ends cut to the same limit: equal ends would make the firmware use the helper value as it is
        rangeStart += rangeStart > 0 ? -1 : 1;
    }
    return {
        cut: rangeStart !== value.rangeStart * factor || rangeEnd !== value.rangeEnd * factor,
        value: {...rest, rangeEnd, rangeStart},
    };
}

export interface RangeCut {
    programIndex: number;
    programName: string;
    blockId: number;
}

function mapVariables(block: Block, f: (v: VariableRef) => VariableRef): Block {
    const convert = (v: ConstantOrValue) => v.type === 'value' ? f(v) : v;
    const modulation = {...block.modulation} as Modulation;
    for (const key of Object.keys(modulation)) {
        if (key !== 'type' && modulation[key]?.type) {
            modulation[key] = convert(modulation[key]);
        }
    }
    // A Delay's target value is not used (and sent as 0)
    return {...block, modulation, targetFactor: changesValue(block) ? convert(block.targetFactor) : block.targetFactor};
}

/**
 * The programs as firmware without the range scale reads them (every scaled range multiplied out, cut to ±2047), and
 * the blocks whose range got cut.
 */
export function withoutRangeScale(programs: FullVMSData): {programs: FullVMSData, cuts: RangeCut[]} {
    const cuts: RangeCut[] = [];
    const converted = programs.map((program, programIndex) => ({
        ...program,
        maps: program.maps.map((map) => ({
            ...map,
            blocks: map.blocks.map((block) => mapVariables(block, (v) => {
                const result = toUnscaled(v);
                if (result.cut && !cuts.some((c) => c.programIndex === programIndex && c.blockId === block.uid)) {
                    cuts.push({blockId: block.uid, programIndex, programName: program.name});
                }
                return result.value;
            })),
        })),
    }));
    return {cuts, programs: converted};
}

/** Does any variable of these programs use a range scale? */
export function usesRangeScale(programs: FullVMSData) {
    let used = false;
    for (const program of programs) {
        for (const map of program.maps) {
            for (const block of map.blocks) {
                mapVariables(block, (v) => {
                    used ||= !!v.rangeScale;
                    return v;
                });
            }
        }
    }
    return used;
}

/** Programs (indices) that set the burst length, which firmware without vms_burst ignores */
export function programsUsingBurst(programs: FullVMSData): number[] {
    return programs.map((program, index) => program.maps.some((map) => map.blocks.some((block) =>
        changesValue(block) && block.target === KnownValue.burstLength)) ? index : -1).filter((i) => i >= 0);
}

/**
 * Programs with noise somewhere between 0 and 100 % (anything but a Jump to 0 or to 100 % or more): older UD3 firmware
 * (without vms_noise_depth) plays that nearly as full noise, current firmware and the PC synth as that depth
 */
export function programsUsingPartialNoise(programs: FullVMSData): number[] {
    return programs.map((program, index) => program.maps.some((map) => map.blocks.some((block) =>
        changesValue(block) && block.target === KnownValue.noise && !(block.modulation.type === ModulationType.step &&
            block.targetFactor.type === 'constant' && (block.targetFactor.value <= 0 || block.targetFactor.value >= 1))))
        ? index : -1).filter((i) => i >= 0);
}

/**
 * The programs as firmware without vms_burst runs them, for the PC twin of such a coil: its writes of the burst length
 * go to the old pTime, which the firmware ignores the same way (VMSW_setKnownValue / VMSW_getCurrentFactor: no case).
 * The note plays continuously.
 */
export function withoutBurst(programs: FullVMSData): FullVMSData {
    if (programsUsingBurst(programs).length === 0) {
        return programs;
    }
    return programs.map((program) => ({
        ...program,
        maps: program.maps.map((map) => ({
            ...map,
            blocks: map.blocks.map((block) => block.target === KnownValue.burstLength ?
                {...block, target: KnownValue.pTime as unknown as AffectedValue} : block),
        })),
    }));
}

const PORTAMENTO_VALUES = [KnownValue.portamento, KnownValue.portamentoSpeed, KnownValue.CC_5];

/** Programs (indices) that use Glide or a portamento value, which firmware without portamento doesn't have */
export function programsUsingPortamento(programs: FullVMSData): number[] {
    return programs.map((program, index) => {
        const uses = program.maps.some((map) => map.options.enablePortamento || map.blocks.some((block) => {
            let found = changesValue(block) && block.target === KnownValue.portamento;
            mapVariables(block, (v) => {
                found ||= PORTAMENTO_VALUES.includes(v.value);
                return v;
            });
            return found;
        }));
        return uses ? index : -1;
    }).filter((i) => i >= 0);
}
