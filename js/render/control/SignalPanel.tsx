import React, {useEffect, useState} from "react";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER} from "../../common/IPCConstantsToRenderer";
import {SignalMetadata, SignalStatePayload} from "../../common/SignalTypes";
import {processIPC} from "../ipc/IPCProvider";
import {useIPCListener} from "../TTComponent";
import {Hint, Icon} from "../TTWidgets";
import {useDataStale} from "./CoilLink";

/*
 * Coil tab "Signals": the UD3's hardware signals (MIN id 45, newer firmware; main/ipc/signals.ts streams them while
 * this tab is open). How a value is judged follows the firmware's own "signals" console monitor (cli_common.c):
 * - UVLO pin and combined fault pin: 1 = fine (shown inverted there)
 * - clock failure: 1 = fault (the monitor's own reading is the other way round, but the user's UD3 shows 0 when fine)
 * - the fault flags (sysfault): 1 = fault
 * - relays and fan: on / off cards
 * - temperatures: OK colour, red while their overtemperature fault is set
 * - bus state: ready fine, charging in progress, faults bad
 */

const KIND_INPUT = 0;
const KIND_OUTPUT = 1;

type Health = 'ok' | 'bad' | 'warn' | 'neutral' | 'unknown' | 'on';

// Signal IDs of the firmware's table (tsk_min.c hw_signals). Newer firmware sends the telemetry names for the analog
// ones ("Bus_State", "Voltage2", ...), so they are recognised by their ID.
const ID_BUS_STATE = 20;
const ID_FEEDBACK_ERRORS = 14;
// Inputs where 1 means fine: UVLO pin, combined fault pin
const ONE_IS_OK = new Set([0, 2]);
// Temperature measurement -> its overtemperature fault flag
const TEMP_FAULT: {[id: number]: number} = {21: 4, 22: 5};

const BUS_STATES: {[value: number]: [string, Health]} = {
    0: ['Off', 'neutral'],
    1: ['Charging', 'warn'],
    2: ['Ready', 'ok'],
    3: ['Temp 1 fault', 'bad'],
    4: ['Temp 2 fault', 'bad'],
    5: ['Temp 3 fault', 'bad'],
    6: ['Overvoltage', 'bad'],
    7: ['Undervoltage', 'bad'],
};

// Plain names by signal ID
const NAMES: {[id: number]: string} = {
    0: 'UVLO pin',
    1: 'Clock',
    2: 'Fault pin',
    3: 'UVLO fault',
    4: 'Temp 1 fault',
    5: 'Temp 2 fault',
    20: 'Bus',
    21: 'Temp 1',
    22: 'Temp 2',
    23: 'Bus voltage',
    24: 'Battery voltage',
    25: 'Battery current',
    26: 'Driver voltage',
    27: 'Primary current',
    28: 'Average power',
};

const UVLO_TEXT = 'Gate driver undervoltage: check the 24 V supply and the gate drive voltage setting';
const TEMP_TEXT = (n: number) => `Temperature ${n} went over its limit: check the cooling and the sensor`;

// What a signal means and what to check when it is in fault (shown on hover)
const EXPLANATIONS: {[id: number]: string} = {
    0: UVLO_TEXT,
    1: 'The UD3\'s crystal clock failed, so all timing is off (a hardware problem)',
    2: 'The combined fault line: firing is blocked while any fault below is set',
    3: UVLO_TEXT,
    4: TEMP_TEXT(1),
    5: TEMP_TEXT(2),
    6: 'The mains breaker limiter stopped the coil so that your breaker stays in (the alarm list says why)',
    7: 'The bus is waiting to charge: if it stays, check the mains, the precharge resistors and the contactors',
    8: 'The connection to the PC was lost (watchdog); reset the kill bit to clear it',
    9: 'The EEPROM checksum was wrong at boot: check all settings and save them again',
    10: 'The bus voltage dropped too low while running: check the wiring and the breakers',
    11: 'Too many pulses without a feedback signal: check the feedback wiring and the tuning',
    12: 'The kill bit is set, so the coil can\'t fire; reset it to clear it',
    13: 'Link control over the MIN connection (not used by Teslaterm, normally off)',
    14: 'Pulses without a feedback signal in time; too many of them cause a feedback fault',
    15: 'Main bus contactor',
    16: 'Charge contactor (bridges the precharge resistors once the bus is charged)',
    17: 'Relay output 3',
    18: 'Relay output 4',
    19: 'Fan output',
    21: 'Temperature sensor 1',
    22: 'Temperature sensor 2',
    26: 'Gate driver supply voltage',
    27: 'Primary current measured by the UD3',
};

// What the bus state means (hover on the Bus card)
const BUS_EXPLANATIONS: {[value: number]: string} = {
    0: 'The bus is switched off',
    1: EXPLANATIONS[7],
    2: 'The bus is charged and ready',
    3: TEMP_TEXT(1),
    4: TEMP_TEXT(2),
    5: 'Temperature 3 went over its limit: check the cooling and the sensor',
    6: 'The bus voltage went over its limit: check the mains voltage and the voltage measurement settings',
    7: EXPLANATIONS[10],
};

/** Hover text: the state, then what it means */
function hintFor(meta: SignalMetadata, state: string) {
    const explanation = EXPLANATIONS[meta.id];
    return `${signalName(meta)}: ${state}` + (explanation ? ` – ${explanation}.` : '');
}

function signalName(meta: SignalMetadata) {
    return NAMES[meta.id] || meta.name?.replace(/_/g, ' ') || `Signal ${meta.id}`;
}

// Not a reason of their own: the combined fault line, charging (a state), the interlock (that is the kill bit) and link
const NOT_A_REASON = new Set([2, 7, 12, 13]);

/** Names of the fault inputs that are set (what keeps the coil from firing), for hover texts and the alarm list */
export function activeFaults(state: SignalStatePayload): string[] {
    const valueOf = (meta: SignalMetadata) => state.values.find((v) => v.id === meta.id)?.value;
    return state.metadata
        .filter((meta) => meta.kind === KIND_INPUT && !NOT_A_REASON.has(meta.id) && meta.id !== ID_FEEDBACK_ERRORS &&
            inputHealth(meta, valueOf(meta)) === 'bad')
        .map(signalName);
}

function inputHealth(meta: SignalMetadata, value: number | undefined): Health {
    if (value === undefined) {
        return 'unknown';
    }
    const active = value !== 0;
    return ONE_IS_OK.has(meta.id) ? (active ? 'ok' : 'bad') : (active ? 'bad' : 'ok');
}

function scaled(meta: SignalMetadata, raw: number) {
    return raw / (meta.divider || 1);
}

/**
 * The range of a measurement in its unit. Newer firmware takes it from the telemetry gauge (already in the unit, e.g.
 * Temp1 0..40 °C = temp1_max, with telemetry names like "Temp1"); the first signal monitor version sent raw values
 * with its own names ("Temp 1").
 */
function rangeOf(meta: SignalMetadata) {
    const fromTelemetry = !!meta.name && !meta.name.includes(' ');
    return fromTelemetry ? {max: meta.max, min: meta.min} : {max: scaled(meta, meta.max), min: scaled(meta, meta.min)};
}

function formatNumber(v: number) {
    return Number.isInteger(v) ? String(v) : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1);
}

function useSignals(coil: number, active: boolean) {
    const [state, setState] = useState<SignalStatePayload>();
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.signals.state, (incoming: SignalStatePayload) => {
        // Without link (not active) the last values stay as they were
        if (incoming.coil === coil && active) {
            setState(incoming);
        }
    });
    useEffect(() => {
        if (!active) {
            return;
        }
        processIPC.send(IPC_CONSTANTS_TO_MAIN.signals.start, coil);
        return () => {
            processIPC.send(IPC_CONSTANTS_TO_MAIN.signals.stop, coil);
        };
    }, [coil, active]);
    return state;
}

/** A small card with a go / no-go border */
function SignalCard(props: {name: string, value: string, unit?: string, health: Health, hint: string,
    bar?: number}) {
    // Coil without link: the last value stays, without its go / no-go colour
    const stale = useDataStale();
    return <Hint hint={props.hint}>
        <div className={'tt-sig-card tt-sig-' + (stale ? 'unknown tt-sig-stale' : props.health)}>
            <div className={'tt-sig-name'}>{props.name}</div>
            <div className={'tt-sig-value'}>
                {props.value}{props.unit && <span className={'tt-sig-unit'}>{props.unit}</span>}
            </div>
            {props.bar !== undefined && <div className={'tt-sig-bar'}>
                <span style={{width: `${Math.max(0, Math.min(1, props.bar)) * 100}%`}}/>
            </div>}
        </div>
    </Hint>;
}

export function SignalPanel(props: {coil: number, active: boolean, offlineNote: string}) {
    const state = useSignals(props.coil, props.active);
    const stale = useDataStale();
    if (stale && (!state || state.error || state.metadata.length === 0)) {
        return <div className={'tt-empty-note'}>{props.offlineNote}</div>;
    }
    if (state?.error) {
        const timedOut = /timed out/i.test(state.error);
        return <div className={'tt-empty-note'}>
            {timedOut ? 'This coil doesn\'t report its hardware signals (that needs a newer UD3 firmware).' :
                `The signals could not be read: ${state.error}`}
        </div>;
    }
    if (!state || state.metadata.length === 0) {
        return <div className={'tt-empty-note'}>Asking the coil for its signals…</div>;
    }
    const valueOf = (meta: SignalMetadata) => state.values.find((v) => v.id === meta.id)?.value;
    const inputs = state.metadata.filter((m) => m.kind === KIND_INPUT);
    const outputs = state.metadata.filter((m) => m.kind === KIND_OUTPUT);
    const analog = state.metadata.filter((m) => m.kind !== KIND_INPUT && m.kind !== KIND_OUTPUT);

    const judged = inputs.map((meta) => ({health: inputHealth(meta, valueOf(meta)), meta}));
    const problems = judged.filter((s) => s.health === 'bad');
    const fine = judged.filter((s) => s.health !== 'bad');

    const busMeta = analog.find((m) => m.id === ID_BUS_STATE);
    const busValue = busMeta ? valueOf(busMeta) : undefined;
    const bus = busValue !== undefined ? BUS_STATES[busValue] ?? [`State ${busValue}`, 'unknown' as Health] : undefined;
    const errorsMeta = analog.find((m) => m.id === ID_FEEDBACK_ERRORS);
    const errors = errorsMeta ? valueOf(errorsMeta) : undefined;
    const measurements = analog.filter((m) => m !== busMeta && m !== errorsMeta);

    const summary = stale ?
        <span className={'tt-sig-summary tt-sig-summary-stale'}><Icon name={'plug'}/> No connection</span> :
        problems.length > 0 ?
        <span className={'tt-sig-summary tt-sig-summary-bad'}>
            <Icon name={'exclamation-octagon-fill'}/> {problems.length === 1 ? '1 fault' : `${problems.length} faults`}
        </span> :
        <span className={'tt-sig-summary tt-sig-summary-ok'}><Icon name={'check-circle-fill'}/> All clear</span>;

    return <div className={'tt-sig'}>
        <div className={'tt-sig-head'}>
            {summary}
            <span className={'tt-note'}>{state.metadata.length} signals · {stale ? 'last values' : 'live from the UD3'}</span>
        </div>

        <section className={'tt-sig-section'}>
            <div className={'tt-section-label'}>Faults and status pins</div>
            <div className={'tt-sig-grid'}>
                {problems.map(({meta}) => <SignalCard
                    key={meta.id}
                    name={signalName(meta)}
                    value={'FAULT'}
                    health={'bad'}
                    hint={hintFor(meta, ONE_IS_OK.has(meta.id) ? 'low (0), not ok' : 'set (1), not ok')}
                />)}
                {bus && <SignalCard
                    name={'Bus'}
                    value={bus[0]}
                    health={bus[1]}
                    hint={`Bus: ${bus[0]} – ` + (BUS_EXPLANATIONS[busValue] ?? 'State of the UD3\'s bus') + '.'}
                />}
                {errors !== undefined && <SignalCard
                    name={'Feedback errors'}
                    value={String(errors)}
                    health={errors > 0 ? 'warn' : 'ok'}
                    hint={EXPLANATIONS[ID_FEEDBACK_ERRORS] + '.'}
                />}
            </div>
            {fine.length > 0 && <div className={'tt-sig-chips'}>
                <span className={'tt-sig-chips-label'}>OK</span>
                {fine.map(({meta, health}) => <Hint key={meta.id} hint={hintFor(meta, health === 'unknown' ?
                    'no value yet' : ONE_IS_OK.has(meta.id) ? 'high (1), ok' : 'not set (0), ok')}>
                    <span className={'tt-sig-chip tt-sig-' + (stale ? 'unknown' : health)}>{signalName(meta)}</span>
                </Hint>)}
            </div>}
        </section>

        {measurements.length > 0 && <section className={'tt-sig-section'}>
            <div className={'tt-section-label'}>Measurements</div>
            <div className={'tt-sig-grid'}>
                {measurements.map((meta) => {
                    const raw = valueOf(meta);
                    const v = raw !== undefined ? scaled(meta, raw) : undefined;
                    const {min, max} = rangeOf(meta);
                    const over = v !== undefined && max > min && v > max;
                    const faultMeta = TEMP_FAULT[meta.id] !== undefined ?
                        state.metadata.find((m) => m.id === TEMP_FAULT[meta.id]) : undefined;
                    const isTemp = TEMP_FAULT[meta.id] !== undefined;
                    const overTemp = isTemp && faultMeta !== undefined && !!valueOf(faultMeta);
                    // Temperatures: red only while their overtemperature fault is set
                    const health: Health = v === undefined ? 'unknown' : isTemp ? (overTemp ? 'bad' : 'ok') :
                        over ? 'bad' : 'neutral';
                    return <SignalCard
                        key={meta.id}
                        name={signalName(meta)}
                        value={v !== undefined ? formatNumber(v) : '–'}
                        unit={meta.unit === 'C' ? '°C' : meta.unit}
                        health={health}
                        bar={v !== undefined && max > min ? (v - min) / (max - min) : undefined}
                        hint={EXPLANATIONS[meta.id] ?
                            `${EXPLANATIONS[meta.id]} ` +
                                `(range ${formatNumber(min)} … ${formatNumber(max)} ${meta.unit})` :
                            `Range ${formatNumber(min)} … ${formatNumber(max)} ${meta.unit}`}
                    />;
                })}
            </div>
        </section>}

        {outputs.length > 0 && <section className={'tt-sig-section'}>
            <div className={'tt-section-label'}>Relays and outputs</div>
            <div className={'tt-sig-grid'}>
                {outputs.map((meta) => {
                    const value = valueOf(meta);
                    const on = value === 1;
                    return <SignalCard
                        key={meta.id}
                        name={signalName(meta)}
                        value={value === undefined ? '–' : on ? 'On' : 'Off'}
                        health={value === undefined ? 'unknown' : on ? 'on' : 'neutral'}
                        hint={hintFor(meta, value === undefined ? 'no value yet' : on ? 'on' : 'off')}
                    />;
                })}
            </div>
        </section>}
    </div>;
}
