import {CoilID} from "../../common/constants";
import {IPC_CONSTANTS_TO_RENDERER, ToastSeverity} from "../../common/IPCConstantsToRenderer";
import {ipcs, processIPC} from "../ipc/IPCProvider";

/*
 * What a connecting coil is waiting for, so a connect that hangs shows where: the coil's status hover shows the current
 * step, and a step that takes longer than STUCK_MS puts a warning with hints into the alarm list.
 */

export type ConnectStep = 'simulator' | 'open' | 'ud3wait' | 'handshake' | 'terminal' | 'info' | 'settings' | 'disarm' |
    'telemetry' | 'manualTerminal';

const STEP_TEXTS: {[step in ConnectStep]: [text: string, whenStuck: string]} = {
    disarm: ['Disarming and resetting the kill bit', 'The UD3 doesn\'t take commands: check the connection.'],
    handshake: ['Waiting for the UD3 to answer (handshake)',
        'Older firmware doesn\'t answer the handshake; Teslaterm then goes on without it after a few tries.'],
    info: ['Asking the UD3 for its firmware info', 'The UD3 doesn\'t answer: check the connection and that it runs ' +
        'its firmware, not the bootloader.'],
    manualTerminal: ['Opening the terminal', 'The UD3 doesn\'t open the terminal: try disconnecting and connecting.'],
    open: ['Opening the connection', 'The port or address doesn\'t open: check it, and that no other program (e.g. ' +
        'another Teslaterm) uses it.'],
    settings: ['Sending the settings (ontime, BPS, burst, QCW, synth)', 'The UD3 doesn\'t confirm the settings: ' +
        'check the connection.'],
    // Before connecting: the coil still counts as disconnected (Simulator.ts)
    simulator: ['Preparing the simulator', 'Look at the progress in the alarm list.'],
    telemetry: ['Starting the telemetry', 'The UD3 doesn\'t start sending telemetry: check the connection.'],
    ud3wait: ['Waiting for the UD3: its Fibernet says it runs only its bootloader, not its firmware',
        'A firmware recovery ("Update firmware…" with "Already in the bootloader") writes the firmware again.'],
    terminal: ['Opening the terminal channel', 'The UD3 doesn\'t answer on the MIN connection: check the connection ' +
        'and the baud rate or address.'],
};

const STUCK_MS = 8000;

interface CurrentStep {
    step: ConnectStep;
    since: number;
    warned: boolean;
}

const current = new Map<CoilID, CurrentStep>();
// Said in addition when a step of this coil is stuck (e.g. no network card is in the coil's network)
const hints = new Map<CoilID, string>();

/** An extra hint for this coil if connecting gets stuck; undefined removes it */
export function setConnectHint(coil: CoilID, hint: string | undefined) {
    if (hint) {
        hints.set(coil, hint);
    } else {
        hints.delete(coil);
    }
}

function send(coil: CoilID, step: ConnectStep | undefined) {
    processIPC.send(IPC_CONSTANTS_TO_RENDERER.connectStep, {
        coil, preparing: step === 'simulator', text: step && STEP_TEXTS[step][0],
    });
}

/** A connecting coil goes on with this step */
export function connectStep(coil: CoilID, step: ConnectStep) {
    current.set(coil, {since: Date.now(), step, warned: false});
    send(coil, step);
}

/** A window that was reloaded, or whose main screen comes back from the VMS editor, is told again */
export function sendConnectStep(coil: CoilID) {
    const step = current.get(coil);
    if (step) {
        send(coil, step.step);
    }
}

/** The coils were closed, their numbers go to other coils */
export function clearConnectSteps() {
    current.clear();
    hints.clear();
}

/** Connected, failed or given up: no step any more */
export function connectDone(coil: CoilID) {
    hints.delete(coil);
    if (current.delete(coil)) {
        send(coil, undefined);
    }
}

/** Called regularly while connecting: warns once per step that takes too long */
export function checkConnectStep(coil: CoilID) {
    const step = current.get(coil);
    if (!step || step.warned || Date.now() - step.since < STUCK_MS) {
        return;
    }
    step.warned = true;
    const [text, whenStuck] = STEP_TEXTS[step.step];
    const hint = hints.get(coil);
    ipcs.coilMisc(coil).openToast(
        'Connecting',
        `Still waiting after ${STUCK_MS / 1000} s: ${text}. ${hint ? hint + ' ' : ''}${whenStuck}`,
        ToastSeverity.warning,
    );
}
