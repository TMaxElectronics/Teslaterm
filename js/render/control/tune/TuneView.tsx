import React, {useContext, useEffect, useRef, useState} from "react";
import {Button, Modal} from "react-bootstrap";
import {getToMainIPCPerCoil} from "../../../common/IPCConstantsToMain";
import {UD3ConfigOption} from "../../../common/IPCConstantsToRenderer";
import {isSweepRunning, MAX_TUNE_POINTS, sweepDurationMs, tunePointCount} from "../../../common/TuneTypes";
import {processIPC} from "../../ipc/IPCProvider";
import {OverlayContainerContext} from "../../PopOutWindow";
import {Hint, Icon, useConfirm} from "../../TTWidgets";
import {actions} from "../Actions";
import {busVoltage, CoilInfo, coilName, isArmed, isConnected} from "../CoilModel";
import {isPlaying, ScreenModel} from "../ScreenModel";
import {useStoredState} from "../scope/ScopeStore";
import {sameValue, useCoilSettings, valueProblem} from "../settings/SettingsStore";
import {SELV_LIMIT_V} from "../TopBar";
import {
    analyseSweep, formatAmps, formatDuration, formatKHz, kHzText, limitPoint, MessageTone, parseKHz, sweepMessage,
    TuneMessage,
} from "./TuneLogic";
import {TunePlot} from "./TunePlot";
import {useTuneStore} from "./TuneStore";

/*
 * The Tune tab of a coil: finds the coil's resonance with the UD3's frequency sweep and sets the start frequency.
 * One instrument with the scope (same panel, graticule, fonts and boxes): a toolbar with the state and the one button
 * that starts or stops the sweep, the result in plain words, the picture (TunePlot.tsx) and the sweep settings.
 *
 * The UD3 measures and finds the peaks (feature "tune_data"); Teslaterm shows them, recommends by a fixed rule
 * (TuneLogic.ts) and writes the settings: each one alone, when its field or the marker is let go, read back
 * afterwards. Nothing is saved to the EEPROM unless the user says so.
 */

export interface TuneViewProps {
    model: ScreenModel;
    coil: CoilInfo;
    // The view is on the screen (its tab is open, or it is in its own window)
    visible: boolean;
    // Settings were sent to the UD3 but not saved to its EEPROM yet
    eepromDirty: boolean;
    setEepromDirty: (dirty: boolean) => any;
    // Shows the coil's console (for firmware without the sweep as data)
    openConsole: () => any;
}

// A setting was written: the UD3's values are read back; no (matching) answer after this long is reported
const READ_BACK_MS = 3000;
// How long the note about a setting that was taken (or saved) stays
const OK_NOTE_MS = 9000;
// After arming: the bus counts as charged when its voltage has stopped changing for this long
const SETTLE_CHECK_MS = 500;
const SETTLE_CHECKS = 3;
// Gives up waiting for the bus after this long (and asks about the voltage it has then)
const SETTLE_TIMEOUT_MS = 20000;
// The UD3 never reported the bus as armed and ready (charging takes its charge delay)
const ARM_TIMEOUT_MS = 20000;

interface Note {
    tone: MessageTone;
    text: string;
    // Good news goes away by itself at this time (the picture needs the room); problems stay
    expires?: number;
}

interface Written {
    name: string;
    value: string;
    // For the messages: "Start frequency", and the unit of the value
    what: string;
    unit: string;
    at: number;
    // The settings as they were when it was written: an answer is a newer object
    before: UD3ConfigOption[] | undefined;
}

// Waiting for the bus after "Arm and sweep"
interface ArmFlow {
    step: 'arming' | 'settling';
    since: number;
    // The bus was already seen on (it went back to waiting because the UD3 reported a fault while charging)
    busSeen?: boolean;
}

const TONE_ICON: {[tone in MessageTone]: string} = {
    error: 'x-octagon',
    info: 'info-circle',
    ok: 'check-circle',
    warn: 'exclamation-triangle',
};

function Message(props: {message: TuneMessage | Note, children?: React.ReactNode}) {
    const {message} = props;
    const causes = 'causes' in message ? message.causes : undefined;
    return <div className={'tt-tune-message tt-tune-message-' + message.tone} role={'status'}>
        <Icon name={TONE_ICON[message.tone]}/>
        <div className={'tt-tune-message-body'}>
            <span>{message.text}</span>
            {props.children}
            {causes && <ul className={'tt-tune-causes'}>{causes.map((cause) => <li key={cause}>{cause}</li>)}</ul>}
        </div>
    </div>;
}

interface FieldProps {
    // The value the coil has, as text (undefined: not known yet)
    value: string | undefined;
    unit: string;
    label: string;
    hint: React.ReactNode;
    // Why a typed value can't be used (undefined: it is fine)
    problemOf: (text: string) => string | undefined;
    onCommit: (text: string) => void;
    disabled?: boolean;
    // Shown as a number on the frequency axis that can be clicked: underlined, with a pencil
    onAxis?: boolean;
    className?: string;
}

/**
 * A number of the UD3 that can be typed over. Enter or leaving the field sends it, Escape takes the old value back; a
 * value the UD3 can't take is marked and not sent.
 */
function TuneField(props: FieldProps) {
    const [draft, setDraft] = useState<string>();
    const text = draft ?? props.value ?? '';
    const problem = draft !== undefined && draft.trim() !== (props.value ?? '') ? props.problemOf(draft) : undefined;
    const input = useRef<HTMLInputElement>(null);
    const commit = () => {
        if (draft !== undefined && !problem && draft.trim() !== '' && !sameValue(draft.trim(), props.value ?? '')) {
            props.onCommit(draft.trim());
        }
        setDraft(undefined);
    };
    // Always a hint element, only suppressed when there is nothing to say: without one the input would be built anew
    // (and lose the focus) the moment a problem appears
    return <Hint hint={problem ? <><b>{problem}</b> (not sent)</> : props.hint ?? props.label}
        suppress={!problem && !props.hint}
        className={'tt-tune-field' + (props.onAxis ? ' tt-tune-field-axis' : '') + (problem ? ' tt-tune-field-bad' : '') +
            (props.disabled ? ' tt-tune-field-off' : '') + (props.className ? ' ' + props.className : '')}>
        <input
            ref={input}
            className={'tt-tune-field-input'}
            value={text}
            disabled={props.disabled || props.value === undefined}
            aria-label={props.label}
            aria-invalid={!!problem}
            inputMode={'decimal'}
            onFocus={(ev) => ev.target.select()}
            onChange={(ev) => setDraft(ev.target.value)}
            onBlur={commit}
            onKeyDown={(ev) => {
                ev.stopPropagation();
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    input.current?.blur();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    setDraft(undefined);
                    // After the draft is gone, so leaving the field doesn't send it
                    window.setTimeout(() => input.current?.blur());
                }
            }}
        />
        <span className={'tt-tune-field-unit'}>{props.unit}</span>
        {props.onAxis && <Icon name={'pencil'} className={'tt-tune-field-pencil'}/>}
    </Hint>;
}

type ArmChoice = 'arm' | 'unarmed' | 'cancel';

export function TuneView(props: TuneViewProps) {
    const {coil, model} = props;
    const store = useTuneStore(coil.id);
    const [settings, settingsStore] = useCoilSettings(coil.id);
    const connected = isConnected(coil);
    const sweep = store.sweep;
    const running = isSweepRunning(sweep);
    const [note, setNote] = useStoredState<Note | undefined>(store, 'note', undefined);
    const [written, setWritten] = useStoredState<Written | undefined>(store, 'written', undefined);
    const [flow, setFlow] = useStoredState<ArmFlow | undefined>(store, 'flow', undefined);
    const [fromAssistant, setFromAssistant] = useStoredState(store, 'fromAssistant', false);
    // The popup "current limit reached" was closed for the sweep that ended so
    const [limitSeen, setLimitSeen] = useStoredState(store, 'limitSeen', false);
    const [confirmDialog, ask] = useConfirm();
    const [armQuestion, setArmQuestion] = useState<(choice: ArmChoice) => void>();
    const dialogContainer = useContext(OverlayContainerContext);
    // What the timers of the arm flow see: the coil as it is then, not as it was when they were started
    const latest = useRef({coil, store});
    latest.current = {coil, store};

    useEffect(() => {
        if (props.visible && connected) {
            store.requestState();
        }
    }, [props.visible, connected]);
    // Not while a sweep runs: the UD3 then holds temporary values in some settings (start frequency among them) and
    // puts the old ones back at the end. Read again after it, in case something read them meanwhile
    useEffect(() => {
        if (props.visible && connected && !running) {
            settingsStore.request();
        }
    }, [props.visible, connected, running]);

    const option = (name: string) => settings.options?.find((o) => o.name === name);
    const numberOf = (name: string) => {
        const value = option(name) ? Number(option(name).current) : NaN;
        return Number.isFinite(value) ? value : undefined;
    };
    const startFreq = numberOf('start_freq');
    const tuneStart = numberOf('tune_start');
    const tuneEnd = numberOf('tune_end');
    const pulseWidth = numberOf('tune_pw');
    const delay = numberOf('tune_delay');
    const samples = numberOf('autotune_s');

    // ── Writing a setting: one at a time, read back afterwards ────────────────────────────────────────────────
    const write = (name: string, value: string, what: string, unit: string) => {
        processIPC.send(getToMainIPCPerCoil(coil.id).commands.setParms, new Map([[name, value]]));
        props.setEepromDirty(true);
        model.log('info', `${what} set to ${value}${unit ? ' ' + unit : ''}`, coil.id);
        setNote(undefined);
        setWritten({at: Date.now(), before: settings.options, name, unit, value, what});
    };
    useEffect(() => {
        if (!written) {
            return;
        }
        const answered = settings.options !== written.before;
        const actual = option(written.name)?.current;
        const withUnit = (value: string) => written.unit === 'kHz' && parseKHz(value) !== undefined ?
            formatKHz(parseKHz(value)) : `${value}${written.unit ? ' ' + written.unit : ''}`;
        const unsaved = ' It is used at once, but only kept when the UD3 is switched off after "Save to EEPROM".';
        if (answered && actual !== undefined && sameValue(actual, written.value)) {
            setWritten(undefined);
            setNote({
                expires: Date.now() + OK_NOTE_MS,
                text: `${written.what} is now ${withUnit(actual)}.${unsaved}`,
                tone: 'ok',
            });
            return;
        }
        // Not the written value (yet): an answer that was already on its way may still be the old one
        const timer = window.setTimeout(() => {
            setWritten(undefined);
            setNote(answered && actual !== undefined ?
                {
                    text: `The UD3 didn't take ${withUnit(written.value)}: ${written.what.toLowerCase()} is ` +
                        `${withUnit(actual)} (the Console tab may show why).`,
                    tone: 'warn',
                } :
                {
                    text: `No answer after setting ${written.what.toLowerCase()} to ${withUnit(written.value)}, so ` +
                        'its value is unknown: check the connection.',
                    tone: 'warn',
                });
        }, Math.max(0, written.at + READ_BACK_MS - Date.now()));
        return () => window.clearTimeout(timer);
    }, [written, settings.options]);
    useEffect(() => {
        if (note?.expires) {
            const timer = window.setTimeout(() => setNote(undefined), Math.max(0, note.expires - Date.now()));
            return () => window.clearTimeout(timer);
        }
    }, [note]);
    // A new sweep: its end may show the popup again
    useEffect(() => {
        if (running && limitSeen) {
            setLimitSeen(false);
        }
    }, [running]);
    const setStartFreq = (kHz: number) => write('start_freq', kHzText(kHz), 'Start frequency', 'kHz');

    // ── What the picture shows ────────────────────────────────────────────────────────────────────────────────
    const configRange = tuneStart !== undefined && tuneEnd !== undefined && tuneStart < tuneEnd ?
        {endKHz: tuneEnd, startKHz: tuneStart} : undefined;
    const sweepRange = sweep.info ? {endKHz: sweep.info.endKHz, startKHz: sweep.info.startKHz} : undefined;
    // A running sweep shows its own range, else the axis is the range the next sweep will have
    const axis = (running ? sweepRange : undefined) ?? configRange ?? sweepRange;
    const hasCurve = sweep.points.some((p) => p);
    const outdated = !running && hasCurve && !!sweepRange && !!axis &&
        (sweepRange.startKHz !== axis.startKHz || sweepRange.endKHz !== axis.endKHz);
    const result = analyseSweep(sweep);

    // ── Starting a sweep ──────────────────────────────────────────────────────────────────────────────────────
    const armed = isArmed(coil);
    const keptOff = model.ui(coil.id).keptOff;
    const blocked: string | undefined =
        !connected ? 'The coil is not connected.' :
        model.inPreview(coil.id) ? 'This coil plays on the PC (preview): switch the preview off to sweep.' :
        coil.ud.killBitSet ? 'The kill bit is set: reset it with "Reset kill bit" above (the Signals tab shows ' +
            'faults), then sweep.' :
        coil.ud.transientActive ? 'TR is running on this coil: stop it first.' :
        isPlaying(model.media) ? 'A song is playing: stop it first.' :
        !settings.options ? 'Reading the settings of the UD3…' :
        !configRange ? 'The start of the sweep range has to be below its end.' :
        undefined;

    /** The sweep switches the bridge hard: above the limit for a bus that is safe to touch, the user decides */
    const checkVoltageAndStart = async () => {
        const now = latest.current.coil;
        const volts = busVoltage(now)?.value;
        if (volts === undefined || volts > SELV_LIMIT_V) {
            const ok = await ask({
                body: <>
                    <p>{volts === undefined ?
                        <>Teslaterm can't read the bus voltage of <b>{coilName(now)}</b>, and the sweep</> :
                        <>The bus of <b>{coilName(now)}</b> is at <b>{volts.toFixed(0)} V</b>, and the sweep</>} switches
                        the bridge hard, which stresses it more the higher the voltage (tuning is normally done below
                        {' '}{SELV_LIMIT_V} V).</p>
                    <p className={'mb-0'}>Only go on if your bridge can take it{isArmed(now) ?
                        '; Cancel leaves the coil armed' : ''}.</p>
                </>,
                confirmLabel: volts === undefined ? 'Sweep anyway' : `Sweep at ${volts.toFixed(0)} V`,
                danger: true,
                title: volts === undefined ? 'Bus voltage unknown: are you sure?' :
                    `Bus above ${SELV_LIMIT_V} V: are you sure?`,
            });
            if (!ok) {
                return;
            }
        }
        setNote(undefined);
        latest.current.store.start();
    };

    const startClicked = async () => {
        if (blocked || running || flow) {
            return;
        }
        if (!armed && coil.ud.busControllable) {
            const choice = await new Promise<ArmChoice>((resolve) => setArmQuestion(() => resolve));
            setArmQuestion(undefined);
            if (choice === 'cancel') {
                return;
            }
            if (choice === 'arm') {
                actions.arm(coil.id);
                model.log('info', 'Armed', coil.id);
                setFlow({since: Date.now(), step: 'arming'});
                return;
            }
        }
        await checkVoltageAndStart();
    };

    // After "Arm and sweep": wait until the UD3 reports the bus as armed, then until its voltage has settled
    const stable = useRef({checks: 0, volts: undefined as number | undefined});
    useEffect(() => {
        if (!flow) {
            return;
        }
        const giveUp = (why: string) => {
            setFlow(undefined);
            setNote({text: `${why} while the coil was being armed: no sweep was started.`, tone: 'warn'});
        };
        if (!connected) {
            giveUp('The connection was lost');
            return;
        }
        const disarmed = () => {
            setFlow(undefined);
            setNote({text: 'The coil was disarmed again: no sweep was started.', tone: 'warn'});
        };
        if (flow.step === 'arming') {
            if (flow.busSeen && !coil.ud.busActive) {
                // For example the E-stop
                disarmed();
                return;
            }
            if (coil.ud.busActive && !flow.busSeen) {
                setFlow({...flow, busSeen: true});
                return;
            }
            // While the bus charges the UD3 reports the kill bit as set (its status bit stands for every fault,
            // also "bus not charged yet"): armed means the bus is on and that bit is gone again
            if (coil.ud.busActive && !coil.ud.killBitSet) {
                stable.current = {checks: 0, volts: undefined};
                setFlow({since: Date.now(), step: 'settling'});
                return;
            }
            const timer = window.setTimeout(() => {
                setFlow(undefined);
                setNote({
                    text: (latest.current.coil.ud.busActive ?
                        'The bus is on, but the UD3 still reports the kill bit or a fault' :
                        'The UD3 didn\'t report the bus as armed') + ', so no sweep started (see the alarms and the ' +
                        'Signals tab).',
                    tone: 'warn',
                });
            }, Math.max(0, flow.since + ARM_TIMEOUT_MS - Date.now()));
            return () => window.clearTimeout(timer);
        }
        if (!coil.ud.busActive) {
            disarmed();
            return;
        }
        if (coil.ud.killBitSet) {
            // The UD3 reports "bus charging" as a fault, sometimes only a moment after the bus is on: wait for it
            // to go again (a kill bit that stays ends the wait there, with a message)
            setFlow({busSeen: true, since: Date.now(), step: 'arming'});
            return;
        }
        const timer = window.setInterval(() => {
            const volts = busVoltage(latest.current.coil)?.value;
            const last = stable.current.volts;
            const steady = volts === undefined ||
                (last !== undefined && Math.abs(volts - last) <= Math.max(2, 0.02 * Math.abs(volts)));
            stable.current = {checks: steady ? stable.current.checks + 1 : 0, volts};
            if (stable.current.checks >= SETTLE_CHECKS || Date.now() - flow.since > SETTLE_TIMEOUT_MS) {
                setFlow(undefined);
                checkVoltageAndStart().catch((e) => console.error('Starting the sweep', e));
            }
        }, SETTLE_CHECK_MS);
        return () => window.clearInterval(timer);
    }, [flow, connected, coil.ud.busActive, coil.ud.killBitSet]);

    // ── Texts ─────────────────────────────────────────────────────────────────────────────────────────────────
    const measuredCount = sweep.points.filter((p) => p).length;
    const progress = sweep.info ? Math.min(100, Math.round(100 * measuredCount / Math.max(1, sweep.info.points))) : 0;
    const pill: {label: string, state: string, hint: string} =
        !connected ? {hint: 'The coil is not connected', label: 'NO LINK', state: 'nolink'} :
        !sweep.supported ? {
            hint: 'The firmware of this UD3 can\'t send the sweep as data yet',
            label: 'NEEDS NEWER FIRMWARE',
            state: 'old',
        } :
        flow ? {hint: 'Waiting for the bus: the sweep starts when its voltage has settled', label: 'ARMING', state: 'wait'} :
        sweep.phase === 'starting' ? {hint: 'The sweep command was sent', label: 'STARTING', state: 'wait'} :
        sweep.phase === 'sweeping' ? {
            hint: 'The UD3 is sending pulses and measuring the current',
            label: `SWEEPING ${progress} %`,
            state: 'live',
        } :
        sweep.phase === 'done' ? {hint: 'The last sweep is complete', label: 'DONE', state: 'done'} :
        sweep.phase === 'stopped' ? {hint: 'The last sweep was stopped before its end', label: 'STOPPED', state: 'stopped'} :
        sweep.phase === 'failed' ? {hint: 'The last sweep was refused or failed', label: 'FAILED', state: 'nolink'} :
        {hint: 'No sweep was run yet', label: 'IDLE', state: 'idle'};
    // Of the running sweep, else of the next one
    const points = running && sweep.info ? sweep.info.points :
        configRange ? tunePointCount(configRange.startKHz, configRange.endKHz) : sweep.info?.points ?? MAX_TUNE_POINTS;
    const duration = samples !== undefined && delay !== undefined ? sweepDurationMs(points, samples, delay) : undefined;

    const message: TuneMessage | undefined = !connected || !sweep.supported ? undefined :
        flow ? {
            text: flow.step === 'arming' ? 'Arming the coil…' :
                `Armed, waiting for the bus voltage to settle (${busVoltage(coil)?.value.toFixed(0) ?? '?'} V)…`,
            tone: 'info',
        } :
        blocked && !running && sweep.phase === 'idle' ? {text: blocked, tone: coil.ud.killBitSet ? 'error' : 'info'} :
        outdated ? {
            text: 'The range changed: the grey curve is the last sweep, kept for comparison.',
            tone: 'info',
        } :
        sweepMessage(sweep, result);
    const armedReminder = armed && !running && !flow && (sweep.phase === 'done' || sweep.phase === 'stopped' ||
        sweep.phase === 'failed');

    const fieldProblem = (name: string, kHzField: boolean) => (text: string) => {
        const o = option(name);
        const value = kHzField ? parseKHz(text) : Number(text.trim());
        if (!o || value === undefined || !Number.isFinite(value)) {
            return 'Not a number';
        }
        if (kHzField) {
            // The UD3 keeps frequencies in steps of 0.1 kHz and reports them as whole-number settings with one
            // decimal: only the range is checked here
            return (o.min !== undefined && value < o.min) || (o.max !== undefined && value > o.max) ?
                `Allowed: ${o.min ?? '…'} to ${o.max ?? '…'} kHz` : undefined;
        }
        return valueProblem(o, String(value));
    };
    const rangeProblem = (name: 'tune_start' | 'tune_end') => (text: string) => {
        const basic = fieldProblem(name, true)(text);
        if (basic) {
            return basic;
        }
        const value = parseKHz(text);
        if (name === 'tune_start' && tuneEnd !== undefined && value >= tuneEnd) {
            return `The start has to be below the end (${formatKHz(tuneEnd)})`;
        }
        if (name === 'tune_end' && tuneStart !== undefined && value <= tuneStart) {
            return `The end has to be above the start (${formatKHz(tuneStart)})`;
        }
        return undefined;
    };
    const kHzValue = (value: number | undefined) => value === undefined ? undefined : kHzText(value);
    const editable = connected && !running && !flow && !model.showMode;
    const allowed = (name: string) => {
        const o = option(name);
        return o?.min !== undefined && o?.max !== undefined ? ` (allowed: ${o.min} to ${o.max})` : '';
    };
    const rangeField = (name: 'tune_start' | 'tune_end', value: number | undefined) => <TuneField
        onAxis
        value={kHzValue(value)}
        unit={'kHz'}
        label={name === 'tune_start' ? 'Sweep start' : 'Sweep end'}
        hint={(name === 'tune_start' ? 'Where the sweep starts' : 'Where the sweep ends') + allowed(name) + '.'}
        problemOf={rangeProblem(name)}
        onCommit={(text) => write(name, kHzText(parseKHz(text)), name === 'tune_start' ? 'Sweep start' : 'Sweep end',
            'kHz')}
        disabled={!editable}
    />;
    const dataBox = (tagText: string, hint: React.ReactNode, children: React.ReactNode) => <Hint hint={hint}>
        <span className={'tt-scope-box'}>
            <span className={'tt-scope-box-tag'}>{tagText}</span>
            {children}
        </span>
    </Hint>;
    const volts = busVoltage(coil);

    const toolbar = <div className={'tt-scope-toolbar'}>
        <div className={'tt-scope-brand'}>
            <span className={'tt-scope-title'}>Tune</span>
            <Hint hint={pill.hint}>
                <span className={'tt-scope-live-label tt-scope-state-' + pill.state}>{pill.label}</span>
            </Hint>
        </div>
        {sweep.supported && connected && (running ?
            <Hint hint={'Stop the sweep; the UD3 puts back every setting it changed.'}>
                <button
                    type={'button'}
                    className={'tt-tune-go tt-tune-go-stop'}
                    disabled={sweep.stopping}
                    onClick={() => store.stop()}
                >
                    <span className={'tt-tune-go-progress'} style={{width: `${progress}%`}}/>
                    <span className={'tt-tune-go-label'}><Icon name={'stop-fill'}/> {sweep.stopping ? 'Stopping…' : 'Stop'}</span>
                </button>
            </Hint> :
            flow ?
                <Hint hint={'Don\'t start the sweep.'}>
                    <button type={'button'} className={'tt-tune-go tt-tune-go-stop'} onClick={() => setFlow(undefined)}>
                        <span className={'tt-tune-go-label'}><Icon name={'x-lg'}/> Cancel</span>
                    </button>
                </Hint> :
                <Hint hint={blocked || 'Start the sweep: one short pulse at each frequency of the range' +
                    (duration !== undefined ? ` (${formatDuration(duration)})` : '') + '.'}>
                    <button
                        type={'button'}
                        className={'tt-tune-go'}
                        disabled={!!blocked || model.showMode}
                        onClick={() => startClicked().catch((e) => console.error('Starting the sweep', e))}
                    ><span className={'tt-tune-go-label'}><Icon name={'play-fill'}/> Start sweep</span></button>
                </Hint>)}
        {connected && dataBox('START',
            'The coil\'s start frequency, as the UD3 holds it now' + allowed('start_freq') + '.', <TuneField
            value={written?.name === 'start_freq' ? written.value : kHzValue(startFreq)}
            unit={'kHz'}
            label={'Start frequency'}
            hint={undefined}
            problemOf={fieldProblem('start_freq', true)}
            onCommit={(text) => setStartFreq(parseKHz(text))}
            disabled={!editable}
        />)}
        {connected && volts && dataBox('BUS', 'Bus voltage of the coil now' + (sweep.info && hasCurve ?
            ` (the last sweep started at ${sweep.info.busVoltage} V)` : '') + '.',
            <span className={'tt-scope-box-value' + (volts.value > SELV_LIMIT_V ? ' tt-tune-high' : '')}>
                {volts.value.toFixed(0)} V
            </span>)}
        <div className={'tt-scope-toolbar-meta'}>
            {fromAssistant && <Hint hint={'Back to the setup assistant, which kept what you entered.'}>
                <button type={'button'} className={'tt-scope-box tt-scope-box-on'} onClick={() => {
                    setFromAssistant(false);
                    model.openAssistant(coil.id);
                }}><Icon name={'arrow-left'}/> Setup assistant</button>
            </Hint>}
            {props.eepromDirty && connected && <Hint hint={
                'Unsaved settings are lost when the UD3 is switched off; click to save them (EEPROM).'}>
                <button type={'button'} className={'tt-scope-box tt-scope-box-on tt-tune-save'}
                    disabled={model.showMode || running}
                    onClick={() => {
                        actions.saveEEPROM(coil.id);
                        props.setEepromDirty(false);
                        model.log('info', 'Settings saved to EEPROM', coil.id);
                        setNote({
                            expires: Date.now() + OK_NOTE_MS,
                            text: 'The settings were saved to the EEPROM of the UD3.',
                            tone: 'ok',
                        });
                    }}>
                    <span className={'tt-dirty-dot'}/>Save to EEPROM
                </button>
            </Hint>}
        </div>
    </div>;

    const atLimit = limitPoint(sweep);
    const dialogs = <>
        {confirmDialog}
        <Modal
            show={atLimit !== undefined && !limitSeen}
            onHide={() => setLimitSeen(true)}
            centered
            className={'tt-confirm'}
            container={dialogContainer}
        >
            <Modal.Header closeButton>
                <Modal.Title>Sweep stopped: current limit reached</Modal.Title>
            </Modal.Header>
            <Modal.Body>
                <p>At <b>{atLimit && formatKHz(atLimit.kHz)}</b> the coil current reached the sweep's safety limit
                    {atLimit && <> (<b>{formatAmps(atLimit.amps)}</b>)</>}, so the UD3 stopped the sweep.</p>
                <p className={'mb-0'}><b>What to do:</b> lower the bus voltage or shorten the pulse
                    {sweep.info ? <> (now {sweep.info.pulseWidthUs}{'\u00a0'}µs)</> : ''}, then sweep
                    again{isArmed(coil) && '; the coil is still armed'}.</p>
            </Modal.Body>
            <Modal.Footer>
                <Hint hint={'Closes this message; the curve and the note above it stay.'}>
                    <Button variant={'primary'} onClick={() => setLimitSeen(true)} autoFocus>OK</Button>
                </Hint>
            </Modal.Footer>
        </Modal>
        <Modal
            show={armQuestion !== undefined}
            onHide={() => armQuestion?.('cancel')}
            centered
            className={'tt-confirm'}
            container={dialogContainer}
        >
            <Modal.Header closeButton>
                <Modal.Title>Arm the coil for the sweep?</Modal.Title>
            </Modal.Header>
            <Modal.Body>
                <p><b>{coilName(coil)}</b> is not armed, so the sweep would measure no current.</p>
                <p className={'mb-0'}>{keptOff ? 'This coil is set to "Keep off": switch it off in the coil\'s ' +
                    'header to arm it.' : <>Use a low bus voltage: Teslaterm asks again above
                    {' '}{SELV_LIMIT_V}{'\u00a0'}V, and the coil stays armed after the sweep.</>}</p>
            </Modal.Body>
            <Modal.Footer>
                <Button variant={'outline-secondary'} onClick={() => armQuestion?.('cancel')}>Cancel</Button>
                <Hint hint={'Sweep with the bus as it is, for a bus that is supplied without being armed from here'}>
                    <Button variant={'outline-secondary'} onClick={() => armQuestion?.('unarmed')}>
                        Sweep without arming
                    </Button>
                </Hint>
                <Button variant={'primary'} onClick={() => armQuestion?.('arm')} autoFocus disabled={keptOff}>
                    <Icon name={'lightning-charge'}/> Arm and sweep
                </Button>
            </Modal.Footer>
        </Modal>
    </>;

    if (!connected || !sweep.supported) {
        return <div className={'tt-scope tt-tune tt-tune-unavailable'} data-bs-theme={'dark'}>
            {toolbar}
            <div className={'tt-tune-need'}>
                {!connected ? <p>Connect to {coilName(coil)} to tune it.</p> : <>
                    <p><b>This view needs newer UD3 firmware.</b></p>
                    <p>The old way still works: type <code>tune</code> in the Console tab, confirm with
                        {' '}<code>y</code> and read the peak from the Scope tab.</p>
                    <button type={'button'} className={'tt-scope-box'} onClick={props.openConsole}>
                        <Icon name={'terminal'}/> Open the console
                    </button>
                </>}
            </div>
            {dialogs}
        </div>;
    }

    return <div className={'tt-scope tt-tune'} data-bs-theme={'dark'}>
        {toolbar}
        <div className={'tt-tune-messages'}>
            {message && <Message message={message}>
                {result.recommended && !outdated && !flow && sweep.phase === 'done' &&
                    (startFreq !== undefined && Math.abs(startFreq - result.recommended.kHz) < 0.05 ?
                        <span className={'tt-tune-inline-note'}>The coil's start frequency is already set to it.</span> :
                        <Hint hint={`Sets the coil's start frequency to ${formatKHz(result.recommended.kHz)}.`}>
                            <button
                                type={'button'}
                                className={'tt-tune-action'}
                                disabled={!editable}
                                onClick={() => setStartFreq(result.recommended.kHz)}
                            >Use recommended ({formatKHz(result.recommended.kHz)})</button>
                        </Hint>)}
                {armedReminder && <Hint hint={'The coil stays armed after a sweep, so you can sweep again.'}>
                    <span className={'tt-tune-inline-note'}><Icon name={'lightning-charge'}/> The coil is still armed.</span>
                </Hint>}
            </Message>}
            {written && <Message message={{text: `Setting ${written.what.toLowerCase()}…`, tone: 'info'}}/>}
            {note && !written && <Message message={note}/>}
        </div>
        {axis ?
            <TunePlot
                sweep={sweep}
                result={result}
                axis={axis}
                outdated={outdated}
                startFreq={written?.name === 'start_freq' ? Number(written.value) : startFreq}
                limits={{max: option('start_freq')?.max ?? 5000, min: option('start_freq')?.min ?? 0}}
                canSet={editable && option('start_freq') !== undefined && !written}
                onSetStartFreq={setStartFreq}
                rangeStart={rangeField('tune_start', running ? axis.startKHz : tuneStart ?? axis.startKHz)}
                rangeEnd={rangeField('tune_end', running ? axis.endKHz : tuneEnd ?? axis.endKHz)}
                emptyNote={running ? undefined : 'No sweep yet'}
            /> :
            <div className={'tt-tune-need'}><p>Reading the settings of the UD3…</p></div>}
        <div className={'tt-tune-settings'}>
            <Hint hint={'How the sweep measures.'}>
                <span className={'tt-scope-settings-title'}>Sweep settings</span>
            </Hint>
            {dataBox('PULSE', 'How long each test pulse is' + allowed('tune_pw') + '.', <TuneField
                value={pulseWidth === undefined ? undefined : String(pulseWidth)}
                unit={'µs'}
                label={'Pulse width'}
                hint={undefined}
                problemOf={fieldProblem('tune_pw', false)}
                onCommit={(text) => write('tune_pw', String(Number(text)), 'Pulse width', 'µs')}
                disabled={!editable}
            />)}
            {dataBox('DELAY', 'The wait after each test pulse' + allowed('tune_delay') + '.',
                <TuneField
                    value={delay === undefined ? undefined : String(delay)}
                    unit={'ms'}
                    label={'Delay'}
                    hint={undefined}
                    problemOf={fieldProblem('tune_delay', false)}
                    onCommit={(text) => write('tune_delay', String(Number(text)), 'Delay', 'ms')}
                    disabled={!editable}
                />)}
            {dataBox('SAMPLES', 'How many test pulses are averaged at each frequency' + allowed('autotune_s') + '.',
                <TuneField
                    value={samples === undefined ? undefined : String(samples)}
                    unit={samples === 1 ? 'pulse' : 'pulses'}
                    label={'Samples'}
                    hint={undefined}
                    problemOf={fieldProblem('autotune_s', false)}
                    onCommit={(text) => write('autotune_s', String(Number(text)), 'Samples', '')}
                    disabled={!editable}
                />)}
            {duration !== undefined && <Hint hint={
                `${points} frequencies × ${samples} pulse${samples === 1 ? '' : 's'} × ${delay} ms.`}>
                <span className={'tt-tune-duration'}>
                    <Icon name={'clock'}/> A sweep takes {formatDuration(duration)}
                    <span className={'tt-tune-duration-sum'}>{points} points × {samples} × {delay} ms</span>
                </span>
            </Hint>}
        </div>
        {dialogs}
    </div>;
}
