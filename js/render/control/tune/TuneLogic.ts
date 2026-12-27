import {
    TunePeak, TunePoint, TuneProblem, TuneReason, TuneState,
} from "../../../common/TuneTypes";

/*
 * What the Tune view says about a sweep. The peaks are the ones the UD3 reports; this file only applies the rule which
 * of them to recommend and words the messages. No peak is ever searched for here.
 */

/** The one number format of the Tune view: kHz with one decimal and a point */
export function formatKHz(kHz: number) {
    return `${kHz.toFixed(1)} kHz`;
}

/** As formatKHz, without the unit (for fields that show the unit next to them) */
export function kHzText(kHz: number) {
    return kHz.toFixed(1);
}

export function formatAmps(amps: number) {
    return `${amps.toFixed(1)} A`;
}

/** A frequency typed by the user ("61,3" works too) in kHz, rounded to the UD3's 0.1 kHz steps */
export function parseKHz(text: string): number | undefined {
    const value = Number(text.trim().replace(',', '.'));
    return text.trim() !== '' && Number.isFinite(value) ? Math.round(value * 10) / 10 : undefined;
}

export interface PeakInfo extends TunePeak {
    // At the very start or end of the sweep range: the resonance may be outside the range
    edge?: 'start' | 'end';
    recommended: boolean;
}

export interface SweepResult {
    peaks: PeakInfo[];
    recommended?: PeakInfo;
}

// A peak on the first or last two points has (almost) nothing measured on one side of it
const EDGE_POINTS = 2;

/**
 * The rule for the recommendation: one peak: that one; two peaks: the lower one (the lower pole); none or more than
 * two: nothing (probably a setup problem). A peak at the edge of the range is never recommended: the resonance may be
 * outside of what was measured. Only a complete sweep has a recommendation.
 */
export function analyseSweep(state: TuneState): SweepResult {
    const points = state.info?.points ?? 0;
    const peaks: PeakInfo[] = [...state.peaks].sort((a, b) => a.kHz - b.kHz).map((peak) => ({
        ...peak,
        edge: points <= 0 ? undefined : peak.index < EDGE_POINTS ? 'start' :
            peak.index >= points - EDGE_POINTS ? 'end' : undefined,
        recommended: false,
    }));
    if (state.phase !== 'done' || peaks.length === 0 || peaks.length > 2 || peaks[0].edge) {
        return {peaks};
    }
    peaks[0].recommended = true;
    return {peaks, recommended: peaks[0]};
}

export type MessageTone = 'info' | 'ok' | 'warn' | 'error';

export interface TuneMessage {
    tone: MessageTone;
    text: string;
    // Things to check, as a list
    causes?: string[];
}

const CAUSE_BUS = 'The bus is not armed, or its voltage is too low to drive a current that can be measured.';
const CAUSE_RANGE = 'The sweep range misses the resonance (change the numbers at the ends of the frequency axis).';
const CAUSE_FEEDBACK = 'The feedback CT is not connected, or its turns or burden are set wrong (Settings tab).';
const CAUSE_PULSE = 'The pulse is too short for the current to build up (Pulse width below).';
const CAUSE_PRIMARY = 'The primary circuit is open: a loose lead, or the tank capacitor is not connected.';

const NO_SIGNAL_CAUSES = [CAUSE_BUS, CAUSE_FEEDBACK, CAUSE_PULSE, CAUSE_RANGE, CAUSE_PRIMARY];

/** Where a sweep that ended at its current limit got to: the last point is the one at the limit */
export function limitPoint(state: TuneState): TunePoint | undefined {
    return state.phase === 'failed' && !state.problem && state.reason === TuneReason.currentLimit ?
        lastPoint(state.points) : undefined;
}

/** A sweep the UD3 ended itself after it had started */
function endedEarly(reason: TuneReason, state: TuneState): TuneMessage | undefined {
    switch (reason) {
        case TuneReason.currentLimit: {
            const last = lastPoint(state.points);
            return {
                text: 'The sweep hit its current limit' + (last ? ` at ${formatKHz(last.kHz)} ` +
                    `(${formatAmps(last.amps)})` : '') + ': lower the bus voltage or shorten the pulse, then sweep again.',
                tone: 'warn',
            };
        }
        case TuneReason.killOrFault:
            return {
                text: 'The kill bit or a fault ended the sweep early: reset the kill bit, then sweep again.',
                tone: 'error',
            };
        case TuneReason.externalInterrupter:
            return {
                text: 'The sweep ended early: the external interrupter input was switched on.',
                tone: 'error',
            };
        case TuneReason.qcw:
            return {
                text: 'The sweep ended early: the coil was set to QCW.',
                tone: 'error',
            };
        case TuneReason.other:
            return {
                text: 'The UD3 couldn\'t send the measured points: check the connection, then sweep again.',
                tone: 'error',
            };
        default:
            return undefined;
    }
}

function refusal(reason: TuneReason): TuneMessage {
    switch (reason) {
        case TuneReason.killOrFault:
            return {
                text: 'The UD3 refused the sweep (kill bit, fault or bus still charging): retry after 2 s, or ' +
                    'reset the kill bit (the Signals tab shows faults).',
                tone: 'error',
            };
        case TuneReason.externalInterrupter:
            return {
                text: 'The sweep can\'t run with "External interrupter input" on: set it to Off in the Settings ' +
                    'tab while tuning.',
                tone: 'error',
            };
        case TuneReason.qcw:
            return {
                text: 'The sweep only works on pulsed coils, not on QCW coils.',
                tone: 'error',
            };
        case TuneReason.invalidRange:
            return {
                text: 'The UD3 refused the sweep settings: the range start must be below its end, and Samples and ' +
                    'Pulse width at least 1.',
                tone: 'error',
            };
        case TuneReason.noCurrent:
            return {
                causes: NO_SIGNAL_CAUSES,
                text: 'No current was measured at any frequency; check:',
                tone: 'warn',
            };
        default:
            return {
                text: 'The UD3 refused the sweep, likely because another one is running (see the Console tab).',
                tone: 'error',
            };
    }
}

function problemMessage(problem: TuneProblem): TuneMessage {
    switch (problem) {
        case 'noAnswer':
            return {
                text: 'The UD3 didn\'t answer: end any program running in the Console tab (e.g. "top"), then sweep ' +
                    'again.',
                tone: 'error',
            };
        case 'timeout':
            return {
                text: 'The sweep stopped sending points, so Teslaterm ended it: check the connection, then sweep ' +
                    'again.',
                tone: 'error',
            };
        case 'connection':
            return {
                text: 'The connection was lost during the sweep: sweep again once the coil is back.',
                tone: 'error',
            };
    }
}

function edgeAdvice(peak: PeakInfo) {
    return peak.edge === 'start' ?
        `The peak at ${formatKHz(peak.kHz)} is at the start of the range: lower the range start and sweep again.` :
        `The peak at ${formatKHz(peak.kHz)} is at the end of the range: raise the range end and sweep again.`;
}

function lastPoint(points: TunePoint[]): TunePoint | undefined {
    for (let i = points.length - 1; i >= 0; i--) {
        if (points[i]) {
            return points[i];
        }
    }
    return undefined;
}

/** The result line: what the sweep found, in plain words */
export function sweepMessage(state: TuneState, result: SweepResult): TuneMessage {
    const info = state.info;
    switch (state.phase) {
        case 'idle':
            return {
                text: 'Start a sweep to find the coil\'s resonance: the UD3 pulses at each frequency and measures ' +
                    'the primary current.',
                tone: 'info',
            };
        case 'starting':
            return {text: 'Starting the sweep…', tone: 'info'};
        case 'sweeping': {
            const measured = state.points.filter((p) => p).length;
            return {
                text: state.stopping ? 'Stopping the sweep…' :
                    `Sweeping from ${formatKHz(info.startKHz)} to ${formatKHz(info.endKHz)}: point ${measured} of ` +
                    `${info.points}.`,
                tone: 'info',
            };
        }
        case 'stopped': {
            const last = lastPoint(state.points);
            return {
                text: 'Sweep stopped' + (last ? ` at ${formatKHz(last.kHz)}` : '') + ', so nothing is recommended.',
                tone: 'warn',
            };
        }
        case 'failed':
            return state.problem ? problemMessage(state.problem) :
                (state.info ? endedEarly(state.reason ?? TuneReason.other, state) : undefined) ??
                refusal(state.reason ?? TuneReason.other);
        case 'done':
            break;
    }
    const peaks = result.peaks;
    const edgePeaks = peaks.filter((p) => p.edge);
    if (peaks.length === 0) {
        return {
            causes: NO_SIGNAL_CAUSES,
            text: 'No clear peak, so nothing is recommended; check:',
            tone: 'warn',
        };
    }
    if (peaks.length > 2) {
        return {
            causes: [
                'The current is so small that noise looks like peaks: arm the bus, or try a longer pulse or more ' +
                    'Samples.',
                CAUSE_FEEDBACK,
                'Something else resonates along with the coil (long leads, another coil close by).',
            ],
            text: `Found ${peaks.length} peaks (${peaks.map((p) => formatKHz(p.kHz)).join(', ')}), more than a ` +
                'coil shows, so none is recommended; check:',
            tone: 'warn',
        };
    }
    if (!result.recommended) {
        // One or two peaks, the lower one at the edge
        return {
            text: edgeAdvice(peaks[0]),
            tone: 'warn',
        };
    }
    const recommended = formatKHz(result.recommended.kHz);
    if (peaks.length === 1) {
        return {text: `Found 1 peak: recommended start frequency ${recommended}.`, tone: 'ok'};
    }
    return {
        text: `Found 2 peaks: recommended start frequency ${recommended} (the lower one` +
            (edgePeaks.length > 0 ? `; the other is at the range ${edgePeaks[0].edge})` : ')') + '.',
        tone: 'ok',
    };
}

/**
 * Scale step per division: the smallest round one that is at least `value`. Finer than a scope's 1-2-5 steps, so the
 * curve fills a low picture (two divisions high) as well.
 */
export function niceStep(value: number) {
    if (!(value > 0)) {
        return 1;
    }
    const exponent = Math.floor(Math.log10(value));
    const base = Math.pow(10, exponent);
    for (const factor of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
        if (factor * base >= value * (1 - 1e-9)) {
            return factor * base;
        }
    }
    return 10 * base;
}

/** Sweep duration in plain words: "about 6 s", "about 2 min 10 s" */
export function formatDuration(ms: number) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    if (seconds < 60) {
        return `about ${seconds} s`;
    }
    const rest = seconds % 60;
    return `about ${Math.floor(seconds / 60)} min${rest > 0 ? ` ${rest} s` : ''}`;
}
