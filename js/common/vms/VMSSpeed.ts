import {AffectedValue, ConstantOrValue, KnownValue, Modulation, ModulationType} from "./VMS";

/*
 * Speeds of VMS blocks in the quantities people think in (user 2026-12-27: "the sine block should have a specified
 * frequency, calculated from the period and the step, the exponential should specify a 'time to zero or time to 1'
 * with like 4x time constant"), converted both ways. The stored numbers (factor, step per period, period) stay what
 * they are: the editor shows the quantity they give and, when a quantity is typed, finds the numbers that come
 * closest.
 *
 * All of it follows the UD3 firmware (common/vms/VMS.c, VMS_calculateValue) on the whole numbers it gets (the wire
 * value, wireConstant):
 * - A block runs first one period after it starts, then every period.
 * - Exponential (param1 = factor × 1000): value × param1 / 1000 (whole numbers). Rising (param1 > 1000) starts from at
 *   least 1000 (0.1 %); falling ends at 0 below 5000 (0.5 %). Done at the target.
 * - Exponential towards target: the difference to the target × param1 / 1000; below 10000 (1 %) it is 0, done.
 * - Linear (param1 = step × 1,000,000): value + param1 every period.
 * - Sine (param3 = step): the count runs from -255 by step until it is above 255, then starts at -255 again: one swing
 *   takes floor(510 / step) + 1 runs.
 * Values of a target: 1,000,000 = 100 % (or ×1); the absolute frequency is in 0.1 Hz (1,000,000 = 100 kHz).
 */

/** Teslaterm keeps block periods at this or more (VMSOperations re-exports it) */
export const MIN_PERIOD_MS = 5;
/** Longest period the speed editor picks by itself (a block notices the key release only when it runs) */
export const MAX_SPEED_PERIOD_MS = 50;
/** A typed speed is reached if the result is this close (relative) */
export const SPEED_TOLERANCE = 0.02;
/** Largest sine step the speed editor uses: 4 runs per swing (larger steps give no proper swing) */
export const MAX_SINE_STEP = 170;

/** Firmware number of a model constant: as DataView.setUint32 truncates it, without the float noise (1.001 × 1000) */
export function wireConstant(value: number, scale: number) {
    return Math.trunc(+(value * scale).toFixed(6));
}

/** Runs a full sine swing takes with this step (VMS.c VMS_SIN: the count runs from -255 to 255, then wraps) */
export function sineSwingRuns(steps: number) {
    return Math.floor(510 / steps) + 1;
}

const UNITY = 1e6;
const EXP_SCALE = 1e3;
const LINEAR_SCALE = 1e6;
const MAX_RUNS = 200000;

/** Runs a falling exponential takes from `from` to the target (VMS_EXP with param1 < 1000), Infinity if never */
export function expFallRuns(param1: number, from: number, target: number) {
    let value = from;
    for (let runs = 1; runs <= MAX_RUNS; ++runs) {
        value = Math.trunc(value * param1 / 1000);
        if (param1 < 1000 && value < 5000) {
            value = 0;
        }
        if (value <= target) {
            return runs;
        }
    }
    return Infinity;
}

/** Runs a rising exponential takes from `from` to the target (VMS_EXP with param1 > 1000) */
export function expRiseRuns(param1: number, from: number, target: number) {
    let value = from;
    for (let runs = 1; runs <= MAX_RUNS; ++runs) {
        if (value < 1000) {
            value = 1000;
        }
        value = Math.min(2147483647, Math.trunc(value * param1 / 1000));
        if (value >= target) {
            return runs;
        }
    }
    return Infinity;
}

/** Runs an exponential towards the target takes from `from` (VMS_EXP_INV with param1 < 1000) */
export function approachRuns(param1: number, from: number, target: number) {
    let value = from;
    for (let runs = 1; runs <= MAX_RUNS; ++runs) {
        let diff = Math.trunc(Math.abs(target - value) * param1 / 1000);
        if (diff < 10000) {
            diff = 0;
        }
        value = target - diff;
        if (value >= target) {
            return runs;
        }
    }
    return Infinity;
}

/** What the speed of a block is shown as */
export type SpeedKind =
    // Sine: swings per second
    'sineHz' |
    // Exponential falling, exponential towards target: 4 time constants (about 2 % left)
    'fallTime' | 'approachTime' |
    // Exponential rising on a % value: from 0 (0.1 %, where the UD3 starts it) to 100 %
    'riseTime' |
    // Exponential on a frequency or another value: time to double or to halve (an octave for a frequency)
    'doubleTime' | 'halfTime' |
    // Linear on a % or × value: time for 100 % (×1) of change
    'linearTime' |
    // Linear on the absolute frequency: Hz per second
    'linearHzPerS';

export interface SpeedView {
    kind: SpeedKind;
    // Field label, e.g. "Time to 0"
    label: string;
    unit: string;
    // The quantity the stored numbers give, rounded as shown
    value: number;
    // Hover hint of the label: what the quantity means
    help: string;
    // What the UD3 does exactly, when it says more than the quantity (e.g. "From 100 %: reaches 0 after 520 ms")
    detail?: string;
    // Linear and exponential: rising (true) or falling
    rising?: boolean;
    // Only a few runs per swing (sine): sounds rough
    roughNote?: string;
}

/** Rounded as the editor shows it: 3 significant digits */
export function roundSpeed(value: number) {
    return Number.isFinite(value) ? +value.toPrecision(3) : value;
}

type Unit = 'percent' | 'factor' | 'hz' | 'other';

function unitOf(target: AffectedValue): Unit {
    switch (target) {
        case KnownValue.onTime:
        case KnownValue.volume:
        case KnownValue.noise:
        case KnownValue.portamento:
        case KnownValue.HyperVoice_Volume:
            return 'percent';
        case KnownValue.frequency:
            return 'factor';
        case KnownValue.freqCurrent:
            return 'hz';
        default:
            return 'other';
    }
}

const constantOf = (v: ConstantOrValue | undefined) => v?.type === 'constant' ? v.value : undefined;

function msText(ms: number) {
    if (!Number.isFinite(ms)) {
        return 'never';
    }
    return ms >= 10000 ? `${roundSpeed(ms / 1000)} s` : `${Math.round(ms)} ms`;
}

function percentText(raw: number) {
    return `${+(raw / 1e4).toFixed(1)} %`;
}

/** The speed field's kind for a block, or undefined where only the stored numbers make sense */
export function speedKind(target: AffectedValue, modulation: Modulation, periodMS: number): SpeedKind | undefined {
    if (!(periodMS > 0)) {
        return undefined;
    }
    const unit = unitOf(target);
    switch (modulation.type) {
        case ModulationType.sine: {
            const step = constantOf(modulation.timeIncrement);
            return step !== undefined && Math.trunc(step) >= 1 && Math.trunc(step) <= MAX_SINE_STEP ? 'sineHz' :
                undefined;
        }
        case ModulationType.exp: {
            const g = constantOf(modulation.growthFactor);
            const param1 = g === undefined ? undefined : wireConstant(g, EXP_SCALE);
            if (param1 === undefined || param1 <= 0 || param1 === 1000) {
                return undefined;
            }
            if (unit === 'factor' || unit === 'hz') {
                return param1 > 1000 ? 'doubleTime' : 'halfTime';
            }
            return param1 > 1000 ? (unit === 'percent' ? 'riseTime' : 'doubleTime') : 'fallTime';
        }
        case ModulationType.exp_inverse: {
            const g = constantOf(modulation.growthFactor);
            const param1 = g === undefined ? undefined : wireConstant(g, EXP_SCALE);
            // At 1000 or more the firmware's direction is falling: it jumps straight to the target. Not on the absolute
            // frequency: the UD3 jumps once less than 10000 (1 kHz there) is left, so most changes are done on the
            // first run and a time would be wrong (approachSpeedNote)
            return param1 !== undefined && param1 > 0 && param1 < 1000 && unit !== 'hz' ? 'approachTime' : undefined;
        }
        case ModulationType.linear: {
            const slope = constantOf(modulation.slope);
            const raw = slope === undefined ? 0 : wireConstant(slope, LINEAR_SCALE);
            if (raw === 0) {
                return undefined;
            }
            return unit === 'percent' || unit === 'factor' ? 'linearTime' : unit === 'hz' ? 'linearHzPerS' : undefined;
        }
        default:
            return undefined;
    }
}

/** Why a block shows the stored numbers although its type has a speed, where it isn't obvious, or undefined */
export function approachSpeedNote(target: AffectedValue, modulation: Modulation) {
    if (modulation.type !== ModulationType.exp_inverse || unitOf(target) !== 'hz') {
        return undefined;
    }
    return 'No time shown here: on the absolute frequency the UD3 jumps straight to the target once less than 1 kHz ' +
        'is left, so a change of up to 1 kHz is done on the first update. For a slower glide use Linear (Hz per ' +
        'second) or an Exponential.';
}

/** The quantity of a stored number (param1, or the sine step) at a period, unrounded */
function quantityOf(kind: SpeedKind, param: number, periodMS: number): number {
    switch (kind) {
        case 'sineHz':
            return 1000 / (sineSwingRuns(param) * periodMS);
        case 'fallTime':
        case 'approachTime':
            return 4 * periodMS / -Math.log(param / 1000);
        case 'riseTime':
            return expRiseRuns(param, 0, UNITY) * periodMS;
        case 'doubleTime':
        case 'halfTime':
            return periodMS * Math.LN2 / Math.abs(Math.log(param / 1000));
        case 'linearTime':
            return periodMS * UNITY / Math.abs(param);
        case 'linearHzPerS':
            // 10 per Hz, per period
            return param / 10 * 1000 / periodMS;
    }
}

/** The stored number of a block that the speed is made of (param1 on the wire, the sine step) */
function storedParam(kind: SpeedKind, modulation: Modulation): number {
    switch (modulation.type) {
        case ModulationType.sine:
            return Math.trunc(constantOf(modulation.timeIncrement));
        case ModulationType.exp:
        case ModulationType.exp_inverse:
            return wireConstant(constantOf(modulation.growthFactor), EXP_SCALE);
        case ModulationType.linear:
            return wireConstant(constantOf(modulation.slope), LINEAR_SCALE);
        default:
            return 0;
    }
}

/** The model value of a stored number */
function withParam(modulation: Modulation, param: number): Modulation {
    const constant = (value: number): ConstantOrValue => ({type: 'constant', value});
    switch (modulation.type) {
        case ModulationType.sine:
            return {...modulation, timeIncrement: constant(param)};
        case ModulationType.exp:
        case ModulationType.exp_inverse:
            return {...modulation, growthFactor: constant(param / EXP_SCALE)};
        case ModulationType.linear:
            return {...modulation, slope: constant(param / LINEAR_SCALE)};
        default:
            return modulation;
    }
}

/** Stored numbers worth trying at a period for a quantity (the ones around the exact solution) */
function candidates(kind: SpeedKind, quantity: number, periodMS: number, rising: boolean): number[] {
    const around = (exact: number, min: number, max: number) => {
        const result: number[] = [];
        // Out of the possible numbers (or not a number at all): the nearest end
        exact = Number.isNaN(exact) ? min : Math.min(max, Math.max(min, exact));
        for (let p = Math.floor(exact) - 2; p <= Math.ceil(exact) + 2; ++p) {
            if (p >= min && p <= max) {
                result.push(p);
            }
        }
        return result.length > 0 ? result : [Math.min(max, Math.max(min, Math.round(exact)))];
    };
    switch (kind) {
        case 'sineHz': {
            const result: number[] = [];
            for (let step = 1; step <= MAX_SINE_STEP; ++step) {
                result.push(step);
            }
            return result;
        }
        case 'fallTime':
        case 'approachTime':
            return around(1000 * Math.exp(-4 * periodMS / quantity), 1, 999);
        case 'riseTime': {
            // g^runs = 1000 (from 0.1 % to 100 %): the smallest factors for the whole run counts around the time
            const result = new Set<number>(around(1000 * Math.pow(1000, periodMS / quantity), 1001, 1e6));
            const runs = Math.max(1, Math.round(quantity / periodMS));
            for (let n = Math.max(1, runs - 1); n <= runs + 1; ++n) {
                for (const p of around(1000 * Math.pow(1000, 1 / n), 1001, 1e6)) {
                    result.add(p);
                }
            }
            return [...result];
        }
        case 'doubleTime':
            return around(1000 * Math.pow(2, periodMS / quantity), 1001, 1e6);
        case 'halfTime':
            return around(1000 * Math.pow(0.5, periodMS / quantity), 1, 999);
        case 'linearTime':
            return around(UNITY * periodMS / quantity, 1, 2e9).map((p) => rising ? p : -p);
        case 'linearHzPerS':
            return around(Math.abs(quantity) * periodMS / 100, 1, 2e9).map((p) => quantity >= 0 ? p : -p);
    }
}

export interface SpeedSolution {
    modulation: Modulation;
    periodMS: number;
    // The quantity it gives (unrounded)
    reached: number;
    // The period was changed to get within the tolerance (or as close as possible)
    periodChanged: boolean;
}

function bestAt(kind: SpeedKind, quantity: number, periodMS: number, rising: boolean) {
    let best: {param: number, reached: number, error: number} | undefined;
    for (const param of candidates(kind, quantity, periodMS, rising)) {
        const reached = quantityOf(kind, param, periodMS);
        const error = Math.abs(reached - quantity) / Math.abs(quantity);
        if (!best || error < best.error - 1e-12) {
            best = {error, param, reached};
        }
    }
    return best;
}

/** The kind of an exponential for a direction (it can be switched between rising and falling); others stay */
function kindFor(kind: SpeedKind, rising: boolean, unit: Unit): SpeedKind {
    switch (kind) {
        case 'fallTime':
        case 'riseTime':
        case 'doubleTime':
        case 'halfTime':
            if (unit === 'factor' || unit === 'hz') {
                return rising ? 'doubleTime' : 'halfTime';
            }
            return rising ? (unit === 'percent' ? 'riseTime' : 'doubleTime') : 'fallTime';
        default:
            return kind;
    }
}

/**
 * The stored numbers for a typed quantity. The period stays if a number at it comes within SPEED_TOLERANCE; else the
 * shortest period from MIN_PERIOD_MS to MAX_SPEED_PERIOD_MS that does, else the closest result (at the old period if
 * it is about as close). `fixedPeriod`: only at that period (the period field changed, the speed stays). `rising`
 * switches the direction (linear, exponential; a falling exponential on a % value turns into a rising one).
 * Undefined where the block's speed has no quantity (speedKind).
 */
export function solveSpeed(target: AffectedValue, modulation: Modulation, periodMS: number, quantity: number,
                           options: {fixedPeriod?: number, rising?: boolean} = {}): SpeedSolution | undefined {
    const current = speedKind(target, modulation, periodMS);
    if (!current || !Number.isFinite(quantity) || quantity === 0 ||
        (current !== 'linearHzPerS' && quantity < 0)) {
        return undefined;
    }
    const currentRising = isRising(current, storedParam(current, modulation));
    const rising = options.rising ?? currentRising;
    const kind = kindFor(current, rising, unitOf(target));
    if (current === 'linearHzPerS' && options.rising !== undefined) {
        quantity = options.rising ? Math.abs(quantity) : -Math.abs(quantity);
    }
    // The shown value typed again: nothing changes (it is what the stored numbers give, rounded)
    if (options.fixedPeriod === undefined && rising === currentRising &&
        roundSpeed(quantity) === speedView(target, modulation, periodMS)?.value) {
        return {modulation, periodChanged: false, periodMS, reached: quantityOf(current, storedParam(current,
            modulation), periodMS)};
    }
    const periods: number[] = [];
    if (options.fixedPeriod !== undefined) {
        periods.push(options.fixedPeriod);
    } else {
        if (periodMS >= MIN_PERIOD_MS) {
            periods.push(periodMS);
        }
        for (let p = MIN_PERIOD_MS; p <= MAX_SPEED_PERIOD_MS; ++p) {
            if (p !== periodMS) {
                periods.push(p);
            }
        }
    }
    let chosen: {param: number, reached: number, error: number, periodMS: number} | undefined;
    let closest: typeof chosen;
    for (const p of periods) {
        const best = bestAt(kind, quantity, p, kind === 'linearTime' ? rising : quantity >= 0);
        if (!best) {
            continue;
        }
        if (withinTolerance(kind, best.reached, quantity)) {
            chosen = {...best, periodMS: p};
            break;
        }
        // Not within the tolerance anywhere: the closest one, the old period if it is about as close
        if (!closest || best.error < closest.error - (closest.periodMS === periodMS ? 0.005 : 1e-12)) {
            closest = {...best, periodMS: p};
        }
    }
    const result = chosen ?? closest;
    if (!result) {
        return undefined;
    }
    return {
        modulation: withParam(modulation, result.param),
        periodChanged: result.periodMS !== periodMS,
        periodMS: result.periodMS,
        reached: result.reached,
    };
}

/**
 * Close enough: within SPEED_TOLERANCE, or a time (a sine: its swing) within half the shortest period (short times can
 * only be reached in whole periods: 31 ms at 5 ms is 30 ms, a period of 31 ms would notice the key release late)
 */
export function withinTolerance(kind: SpeedKind, reached: number, quantity: number) {
    if (Math.abs(reached - quantity) <= SPEED_TOLERANCE * Math.abs(quantity)) {
        return true;
    }
    const slack = MIN_PERIOD_MS / 2;
    switch (kind) {
        case 'sineHz':
            return Math.abs(1000 / reached - 1000 / quantity) <= slack;
        case 'linearHzPerS':
            return false;
        default:
            return Math.abs(reached - quantity) <= slack;
    }
}

function isRising(kind: SpeedKind, param: number) {
    switch (kind) {
        case 'riseTime':
        case 'doubleTime':
        case 'approachTime':
            return true;
        case 'fallTime':
        case 'halfTime':
            return false;
        case 'linearTime':
        case 'linearHzPerS':
            return param > 0;
        case 'sineHz':
            return true;
    }
}

const FOUR_TAU = 'about 2 % left: 4 time constants';

/** How the speed of a block is shown, or undefined where only the stored numbers make sense (speedKind) */
export function speedView(target: AffectedValue, modulation: Modulation, periodMS: number,
                          targetFactor?: ConstantOrValue): SpeedView | undefined {
    const kind = speedKind(target, modulation, periodMS);
    if (!kind) {
        return undefined;
    }
    const param = storedParam(kind, modulation);
    const value = roundSpeed(quantityOf(kind, param, periodMS));
    const unit = unitOf(target);
    const targetRaw = constantOf(targetFactor) === undefined ? undefined :
        wireConstant(constantOf(targetFactor), UNITY);
    const every = `${periodMS} ms`;
    switch (kind) {
        case 'sineHz': {
            const runs = sineSwingRuns(param);
            return {
                help: `How often the value swings up and down per second. The UD3 updates it every ${every}, ` +
                    `${runs} times per swing; at most ${roundSpeed(1000 / (4 * MIN_PERIOD_MS))} Hz (4 updates per ` +
                    `swing at ${MIN_PERIOD_MS} ms). Teslaterm picks the step per update (${param} now) and keeps the ` +
                    'period if it can.',
                kind,
                label: 'Frequency',
                roughNote: runs < 10 ? `Only ${runs} updates per swing: it moves in coarse steps.` : undefined,
                unit: 'Hz',
                value,
            };
        }
        case 'fallTime': {
            const to = targetRaw !== undefined && targetRaw > 0 ? targetRaw : 0;
            const runs = expFallRuns(param, UNITY, to);
            return {
                detail: unit === 'percent' ? `From 100 % it reaches ${to > 0 ? `the target ${percentText(to)}` : '0'} ` +
                    `after ${msText(runs * periodMS)}${to > 0 ? '' : ' (the UD3 sets it to 0 below 0.5 %)'}.` :
                    undefined,
                help: `How fast it falls: in this time the value drops to about 2 % of where it started (${FOUR_TAU}). ` +
                    `It falls quickly at first, then slower, and stops at its target. Stored as ×${param / 1000} every ` +
                    `${every}.`,
                kind,
                label: 'Time to 0',
                rising: false,
                unit: 'ms',
                value,
            };
        }
        case 'approachTime': {
            const to = targetRaw !== undefined && targetRaw > 0 ? targetRaw : UNITY;
            const runs = approachRuns(param, 0, to);
            return {
                detail: unit === 'percent' ? `From 0 it reaches ${targetRaw !== undefined ? 'the target ' : ''}` +
                    `${percentText(to)} after ${msText(runs * periodMS)} (the UD3 jumps to the target once less ` +
                    'than 1 % is left).' : undefined,
                help: 'How fast it gets to the target: in this time about 2 % of the way is left (4 time ' +
                    'constants). Fast at first, slowing down near the target. Stored as: the remaining difference ' +
                    `×${param / 1000} every ${every}.`,
                kind,
                label: 'Time to the target',
                unit: 'ms',
                value,
            };
        }
        case 'riseTime': {
            const to = targetRaw !== undefined && targetRaw > 0 && targetRaw !== UNITY ? targetRaw : undefined;
            return {
                detail: to !== undefined ? `To the target ${percentText(to)}: ${msText(expRiseRuns(param, 0, to) *
                    periodMS)}.` : undefined,
                help: 'How fast it rises: the time from 0 to 100 %. The UD3 starts a rising exponential at 0.1 % at the ' +
                    `least, then multiplies it by ×${param / 1000} every ${every}: slow at first, then faster. It stops ` +
                    'at its target.',
                kind,
                label: 'Time from 0 to 100 %',
                rising: true,
                unit: 'ms',
                value,
            };
        }
        case 'doubleTime':
        case 'halfTime': {
            const octave = unit === 'factor' || unit === 'hz';
            const up = kind === 'doubleTime';
            return {
                detail: unit !== 'hz' ? undefined : up ? 'From below 100 Hz the UD3 starts the curve at 100 Hz.' :
                    'Once it is below 500 Hz the UD3 jumps straight to the target (a target below 500 Hz is reached ' +
                    'early).',
                help: (octave ? `The time for one octave ${up ? 'up' : 'down'} (the frequency ${up ? 'doubles' :
                    'halves'}).` : `The time in which the value ${up ? 'doubles' : 'halves'}.`) +
                    ` Stored as ×${param / 1000} every ${every}.`,
                kind,
                label: octave ? `Time per octave ${up ? 'up' : 'down'}` : `Time to ${up ? 'double' : 'halve'}`,
                rising: up,
                unit: 'ms',
                value,
            };
        }
        case 'linearTime': {
            const rising = param > 0;
            const what = unit === 'factor' ? '×1' : '100 %';
            return {
                help: `How fast it changes at an even speed: the time for ${what} of change (${rising ? 'up' :
                    'down'}). Stored as ${rising ? '+' : '-'}${unit === 'factor' ? `×${Math.abs(param) / UNITY}` :
                    percentText(Math.abs(param))} every ${every}.`,
                kind,
                label: unit === 'factor' ? 'Time for ×1 of change' : rising ? 'Time from 0 to 100 %' :
                    'Time from 100 % to 0',
                rising,
                unit: 'ms',
                value,
            };
        }
        case 'linearHzPerS':
            return {
                help: `How fast the frequency changes, in Hz per second (negative: falling). Stored as ` +
                    `${param > 0 ? '+' : ''}${param / 10} Hz every ${every}.`,
                kind,
                label: 'Change per second',
                rising: param > 0,
                unit: 'Hz/s',
                value,
            };
    }
}

/**
 * A short text of the speed for sentences, e.g. "about 2 % left after 390 ms", or undefined. With the target (a
 * constant), a time to a target between 0 and 100 % is the time to that target.
 */
export function speedText(target: AffectedValue, modulation: Modulation, periodMS: number,
                          targetFactor?: ConstantOrValue) {
    const view = speedView(target, modulation, periodMS);
    if (!view) {
        return undefined;
    }
    const ms = (v: number) => msText(v);
    const to = constantOf(targetFactor) === undefined ? undefined : wireConstant(constantOf(targetFactor), UNITY);
    const percent = unitOf(target) === 'percent';
    const param = storedParam(view.kind, modulation);
    switch (view.kind) {
        case 'sineHz':
            return `${view.value} Hz`;
        case 'fallTime':
            if (to !== undefined && to > 0) {
                // Stops at its target: the time to 0 says nothing about it
                return percent ? `from 100 % in ${ms(expFallRuns(param, UNITY, to) * periodMS)}` : undefined;
            }
            return `about 2 % left after ${ms(view.value)}`;
        case 'approachTime':
            return `there in about ${ms(view.value)}`;
        case 'riseTime':
            if (to !== undefined && to > 0 && to < UNITY) {
                return `from 0 in ${ms(expRiseRuns(param, 0, to) * periodMS)}`;
            }
            return `0 to 100 % in ${ms(view.value)}`;
        case 'doubleTime':
        case 'halfTime': {
            const up = view.kind === 'doubleTime';
            return view.label.includes('octave') ? `an octave ${up ? 'up' : 'down'} in ${ms(view.value)}` :
                `${up ? 'doubles' : 'halves'} in ${ms(view.value)}`;
        }
        case 'linearTime':
            return `${view.label.replace('Time ', '').replace('for ', '')} in ${ms(view.value)}`;
        case 'linearHzPerS':
            return `${view.value} Hz per second`;
    }
}
