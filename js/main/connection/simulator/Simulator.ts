import {ChildProcessWithoutNullStreams, execFile, execFileSync, spawn} from "child_process";
import {app} from "electron";
import fs from "fs";
import os from "os";
import path from "path";
import {fixSimOptions} from "../../../common/ConnectionConfig";
import {CoilID, UD3ConnectionType} from "../../../common/constants";
import {SimConnectionOptions} from "../../../common/SingleConnectionOptions";
import {locateSimProgram} from "../../../common/SimProgram";
import {ToastSeverity} from "../../../common/IPCConstantsToRenderer";
import {ipcs} from "../../ipc/IPCProvider";
import {findCachedCoil, setLastSimProgram} from "../../UIConfigHandler";
import {disconnectFrom} from "../connection";
import {connectStep} from "../ConnectSteps";
import {ensureSimulatorProgram, resolveSimulator} from "./SimBuild";
import {choiceProgram} from "./SimStore";

/*
 * UD3 simulators started for the connection "Simulated Coil" (with or without a simulated Fibernet): the UD3 firmware
 * built for the PC (UD3/simulator): a program of the user's own, or one Teslaterm gets or builds (SimBuild.ts).
 * It is POSIX only, so on Windows it runs in WSL (Teslaterm's simulators are Linux programs in a Windows folder: they
 * are copied into the simulator's working folder in WSL and started there). Each coil gets its own simulator
 * in a fresh working folder (its EEPROM files), on a UDP port the system picks (the simulator prints
 * "UD3SIM_PORT=<n>"); Teslaterm then connects to it like to a network UD3. A simulator keeps running while its coil
 * reconnects and is stopped when the coils are closed (back to the connect screen) or Teslaterm quits. One that stops by
 * itself is started again in the same folder and on the same port, so the coil's reconnect finds it. It gets the coil's
 * chosen settings again at every start.
 *
 * If Teslaterm crashes or is killed, it can't stop its simulators: they end by themselves when their stdin closes
 * (UD3SIM_EXIT_ON_STDIN_CLOSE; simulators that don't know the variable ignore it).
 *
 * Simulator options used (sim_config.h): --port 0, --no-pty (the pseudo terminal belongs to the user's own simulator),
 * --fibernet, --config FILE [--config-readonly].
 */

// The first start of WSL can take a while
const START_TIMEOUT_MS = 30_000;
// Lines of the simulator's output kept for error messages
const KEPT_LINES = 30;
// A simulator that stopped is started again after this time. Not if it ran for less than QUICK_STOP_MS this many times
// in a row
const RESTART_DELAY_MS = 500;
const QUICK_STOP_MS = 10_000;
const MAX_QUICK_STOPS = 3;

/*
 * Runs in WSL (bash -c): a fresh working folder, the settings file's Windows path converted, then the simulator.
 * $1: program (Linux path, or a Windows path if $3 is "win"), $2: settings file (Windows path or empty), $4: working
 * folder to use again (or empty), then the simulator's arguments.
 */
const WSL_WRAPPER = [
    'prog="$1"; cfg="$2"; kind="$3"; dir="$4"; shift 4',
    'if [ "$kind" = win ]; then prog="$(wslpath -u "$prog")"; fi',
    'prog="${prog/#\\~/$HOME}"',
    '[ -d "$dir" ] || dir="$(mktemp -d /tmp/teslaterm-ud3sim.XXXXXX)"',
    'cd "$dir" || exit 1',
    'echo "UD3SIM_DIR=$dir"',
    'export UD3SIM_EXIT_ON_STDIN_CLOSE=1',
    // A program in a Windows folder runs from a copy: Windows files may not count as programs in WSL, and the
    // file stays free to be replaced by a new build
    'if [ "$kind" = win ] && [ -f "$prog" ]; then',
    '  mkdir -p "$dir/.program" && cp "$prog" "$dir/.program/ud3sim" && chmod +x "$dir/.program/ud3sim" && ' +
    'prog="$dir/.program/ud3sim"',
    'fi',
    'if [ -n "$cfg" ]; then set -- "$@" --config "$(wslpath -u "$cfg")"; fi',
    'echo "UD3SIM_IP=$(hostname -I | awk \'{print $1}\')"',
    'echo "UD3SIM_PID=$$"',
    'if [ ! -x "$prog" ]; then echo "UD3SIM_MISSING=$prog"; exit 127; fi',
    'exec "$prog" "$@"',
].join('\n');

export interface SimulatorAddress {
    address: string;
    port: number;
}

class SimulatorProcess {
    public readonly key: string;
    public readonly ready: Promise<SimulatorAddress>;
    // Resolves when the simulator ended without being stopped from here
    public readonly lost: Promise<void>;
    // Its working folder, once known
    public folder?: string;
    public readyAt?: number;
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly wslDistro?: string;
    private readonly output: string[] = [];
    private linuxPID?: number;
    private missing = false;
    // Ended by a signal (a crash) before it listened
    private crashedAtStart = false;
    private exited = false;
    private stopped = false;

    constructor(key: string, command: string, args: string[], cwd: string | undefined, wslDistro?: string) {
        this.key = key;
        this.wslDistro = wslDistro;
        this.folder = cwd;
        this.child = spawn(command, args, {
            cwd, env: {...process.env, UD3SIM_EXIT_ON_STDIN_CLOSE: '1'}, windowsHide: true,
        });
        this.lost = new Promise((resolve) => this.child.on('exit', () => !this.stopped && resolve()));
        // stdin stays open: the simulator's console reads it
        let address = wslDistro === undefined ? '127.0.0.1' : undefined;
        this.ready = new Promise<SimulatorAddress>((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('The simulator didn\'t report its UDP port, so it may be too old: choose a newer one.' +
                    this.lastOutput()));
                this.stop();
            }, START_TIMEOUT_MS);
            const onLine = (line: string) => {
                this.keep(line);
                if (/^(Simulated Fibernet|Settings)/.test(line)) {
                    // Dropped packets and settings file messages, for the log
                    console.log('UD3 simulator: ' + line);
                }
                const [name, value] = line.trim().split('=', 2);
                if (name === 'UD3SIM_IP') {
                    address = value;
                } else if (name === 'UD3SIM_DIR') {
                    this.folder = value;
                } else if (name === 'UD3SIM_PID') {
                    this.linuxPID = Number.parseInt(value, 10);
                } else if (name === 'UD3SIM_MISSING') {
                    clearTimeout(timeout);
                    reject(new Error(`The simulator program ${value} was not found: choose another one in the ` +
                        `coil's settings.`));
                    this.missing = true;
                } else if (name === 'UD3SIM_PORT' && address) {
                    clearTimeout(timeout);
                    this.readyAt = Date.now();
                    resolve({address, port: Number.parseInt(value, 10)});
                }
            };
            readLines(this.child.stdout, onLine);
            readLines(this.child.stderr, (line) => this.keep(line));
            this.child.on('error', (err: NodeJS.ErrnoException) => {
                clearTimeout(timeout);
                this.exited = true;
                reject(err.code === 'ENOENT' && wslDistro !== undefined ?
                    new Error('The simulator needs WSL on Windows: enter "wsl --install" in a terminal, restart ' +
                        'the PC, then connect again.') :
                    new Error(`Could not start the simulator: ${err.message}`));
            });
            this.child.on('exit', (code, signal) => {
                clearTimeout(timeout);
                this.exited = true;
                // (a shell or WSL reports a signal as 128 + its number)
                this.crashedAtStart = !this.stopped && this.readyAt === undefined && (code === null || code > 128);
                reject(wslDistro !== undefined && !this.linuxPID && !this.missing ?
                    new Error('WSL didn\'t start a Linux system: enter "wsl --install" in a terminal, restart the ' +
                        'PC, then connect again.' + this.lastOutput()) :
                    new Error(`The simulator stopped (exit code ${code ?? signal}).` + this.lastOutput()));
            });
        });
        // Nobody waits once it is running
        this.ready.catch(() => undefined);
    }

    public get crashed() {
        return this.crashedAtStart;
    }

    public get running() {
        return !this.exited;
    }

    /** wait: before Teslaterm quits (it would end before an asynchronous kill in WSL ran) */
    public stop(wait = false) {
        this.stopped = true;
        if (this.exited) {
            return;
        }
        if (this.wslDistro !== undefined && this.linuxPID) {
            // Ending wsl.exe doesn't reliably end the process inside WSL
            const args = [...distroArgs(this.wslDistro), '-e', 'kill', String(this.linuxPID)];
            if (wait) {
                try {
                    execFileSync('wsl.exe', args, {timeout: 5000, windowsHide: true});
                } catch (e) {
                    console.warn('Stopping the simulator', e);
                }
                this.child.kill();
            } else {
                execFile('wsl.exe', args, {windowsHide: true}, () => this.child.kill());
            }
        } else {
            this.child.kill();
        }
        this.exited = true;
    }

    private keep(line: string) {
        this.output.push(line);
        if (this.output.length > KEPT_LINES) {
            this.output.shift();
        }
    }

    private lastOutput() {
        const lines = this.output.filter((line) => line.trim() && !line.startsWith('UD3SIM_')).slice(-6);
        return lines.length > 0 ? '\nIts last output:\n' + lines.join('\n') : '';
    }
}

function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void) {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
        // A lone \r ends a line too: the UD3 console's banner can end a line with \r only, and "UD3SIM_PORT=…"
        // printed right after it was then glued to that line and not found
        // (wsl.exe's own messages are UTF-16: without the zero bytes they are readable)
        const lines = (rest + chunk.replace(/\0/g, '')).split(/\r\n|\r|\n/);
        rest = lines.pop();
        // The console uses terminal colours
        lines.forEach((line) => onLine(line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')));
    });
}

function distroArgs(distro: string) {
    return distro ? ['-d', distro] : [];
}

const simulators = new Map<CoilID, SimulatorProcess>();
// Counts up when all simulators are stopped: a coil that was still waiting for the build then starts none any more
let stops = 0;

/** Folder for the settings files Teslaterm writes for simulators */
function simulatorFolder() {
    const folder = path.join(app.getPath('userData'), 'simulator');
    fs.mkdirSync(folder, {recursive: true});
    return folder;
}

/**
 * Settings that come with Teslaterm (assets/sim-presets, the format of the settings export). The simulator can't read
 * them inside Teslaterm's program archive, so it gets a copy. What a file doesn't name keeps the firmware's default;
 * "simulator-default" names nothing, but with a settings file the EEPROM is valid (an empty one is a fault that keeps
 * the coil killed).
 */
function writePreset(name: 'simulator-default' | 'small-coil'): string {
    const file = path.join(simulatorFolder(), `preset-${name}.json`);
    fs.writeFileSync(file, fs.readFileSync(path.join(app.getAppPath(), 'assets', 'sim-presets', `${name}.json`)));
    return file;
}

/** The settings Teslaterm cached for a coil as a settings file */
function writeCachedSettings(key: string, uid: string | undefined): string {
    const cached = findCachedCoil(key, uid);
    if (!cached) {
        console.warn(`No settings of the coil "${key}" are kept any more: the simulated coil gets the defaults`);
        return writePreset('simulator-default');
    }
    const settings: {[name: string]: string} = {};
    for (const [name, value] of cached.entry.config) {
        settings[name] = value;
    }
    // Text settings aren't cached; the name is kept with the cache
    settings.ud_name = cached.name;
    const file = path.join(simulatorFolder(), `cached-${(key + (uid || '')).replace(/[^\w.-]+/g, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
    return file;
}

/**
 * ownBuild: the program, unless the options name one; again: port and working folder of the simulator this one replaces
 */
function start(
    key: string, options: SimConnectionOptions, ownBuild: string | undefined, fibernet: boolean,
    again?: {port: number, folder?: string},
): SimulatorProcess {
    const args = ['--port', String(again?.port ?? 0), '--no-pty'];
    if (fibernet) {
        args.push('--fibernet');
    }
    let settingsFile = '';
    if (options.configSource === 'cached') {
        settingsFile = writeCachedSettings(options.cachedCoil.trim(), options.cachedCoilID);
        args.push('--config-readonly');
    } else if (options.configSource === 'file') {
        settingsFile = options.configFile.trim();
        if (!options.writeBack) {
            args.push('--config-readonly');
        }
    } else if (options.configSource !== 'empty') {
        settingsFile = writePreset(options.configSource === 'small' ? 'small-coil' : 'simulator-default');
        args.push('--config-readonly');
    }
    // Teslaterm's own simulators run in WSL's default distribution
    const windows = process.platform === 'win32';
    const location = ownBuild ? locateSimProgram(ownBuild, windows) :
        locateSimProgram(options.program, windows, options.wslDistro);
    const program = location.path;
    if (location.wsl) {
        return new SimulatorProcess(key, 'wsl.exe', [
            ...distroArgs(location.distro), '-e', 'bash', '-c', WSL_WRAPPER, 'teslaterm-ud3sim',
            program, settingsFile, location.windowsPath ? 'win' : 'linux', again?.folder ?? '', ...args,
        ], undefined, location.distro);
    }
    if (settingsFile) {
        args.push('--config', settingsFile);
    }
    const cwd = again?.folder ?? fs.mkdtempSync(path.join(os.tmpdir(), 'teslaterm-ud3sim-'));
    return new SimulatorProcess(key, program.replace(/^~(?=\/|$)/, os.homedir()), args, cwd);
}

/** Starts the simulator again if it stops by itself. quickStops: how often in a row it did so soon after its start */
function keepRunning(
    coil: CoilID, simulator: SimulatorProcess, startAgain: (folder?: string) => SimulatorProcess, quickStops = 0,
) {
    const onLost = () => {
        if (simulators.get(coil) !== simulator) {
            // Stopped or replaced meanwhile
            return;
        }
        const quick = simulator.readyAt === undefined || Date.now() - simulator.readyAt < QUICK_STOP_MS;
        const stopsInARow = quick ? quickStops + 1 : 0;
        console.warn(`Coil ${coil}: the simulator stopped by itself (${stopsInARow} times soon after its start)`);
        if (stopsInARow >= MAX_QUICK_STOPS) {
            giveUp(coil);
            return;
        }
        setTimeout(() => {
            if (simulators.get(coil) !== simulator) {
                return;
            }
            try {
                const next = startAgain(simulator.folder);
                simulators.set(coil, next);
                keepRunning(coil, next, startAgain, stopsInARow);
            } catch (e) {
                console.error('Starting the simulator again', e);
                giveUp(coil);
            }
        }, RESTART_DELAY_MS);
    };
    simulator.ready.then(() => simulator.lost.then(onLost), onLost);
}

function giveUp(coil: CoilID) {
    simulators.delete(coil);
    ipcs.coilMisc(coil).openToast(
        'Simulated Coil',
        'The simulator keeps stopping: choose another one in the coil\'s settings, then connect.',
        ToastSeverity.error,
    );
    disconnectFrom(coil).catch((e) => console.error('Disconnecting from the simulator', e));
}

/**
 * The simulator for this coil, started if it isn't running with these options yet. Resolves once it listens.
 * Throws (with a message for the user) if it can't be started.
 */
export async function ensureSimulator(
    coil: CoilID, type: UD3ConnectionType.sim_min | UD3ConnectionType.sim_fibernet, savedOptions: SimConnectionOptions,
): Promise<SimulatorAddress> {
    // Options saved by an older Teslaterm name their program and keep it
    const options = fixSimOptions(savedOptions);
    const key = JSON.stringify([type, options]);
    let simulator = simulators.get(coil);
    if (!simulator || !simulator.running || simulator.key !== key) {
        simulator?.stop();
        const stopsBefore = stops;
        let ownBuild: string | undefined;
        if (!options.ownProgram) {
            const choice = await resolveSimulator(options);
            ownBuild = choiceProgram(choice);
            // First use: get or build it. Several coils connecting at once wait for the same build
            // (said again with every step: the first one can come before the coil's screen is there)
            const built = await ensureSimulatorProgram(choice, (progress) => {
                if (stops === stopsBefore) {
                    connectStep(coil, 'simulator');
                    ipcs.coilMisc(coil).openToast(
                        'Simulated Coil',
                        `Getting the UD3 simulator ready (only the first time): ${progress}`,
                        ToastSeverity.info, 'sim-build',
                    );
                }
            });
            if (stops !== stopsBefore) {
                throw new Error('The coils were closed while the simulator was made ready.');
            }
            if (built) {
                ipcs.coilMisc(coil).openToast(
                    'Simulated Coil', 'The UD3 simulator is ready, connecting…', ToastSeverity.info, 'sim-build',
                );
            }
        }
        const fibernet = type === UD3ConnectionType.sim_fibernet;
        let started: SimulatorProcess;
        // Older simulators crash now and then while they start: tried again. Any other failure is reported by whoever
        // connects
        for (let crashes = 0; ; ++crashes) {
            started = start(key, options, ownBuild, fibernet);
            simulators.set(coil, started);
            await started.ready.catch(() => undefined);
            if (!started.crashed || crashes + 1 >= MAX_QUICK_STOPS || stops !== stopsBefore) {
                break;
            }
            console.warn(`Coil ${coil}: the simulator crashed while starting, starting it again`);
        }
        simulator = started;
        started.ready.then(
            ({port}) => keepRunning(
                coil, started, (folder) => start(key, options, ownBuild, fibernet, {folder, port}),
            ),
            () => undefined,
        );
    }
    const address = await simulator.ready;
    if (options.ownProgram) {
        // The next coil with a program of the user's own starts with one that works
        setLastSimProgram(options.program.trim());
    }
    return address;
}

/** wait: Teslaterm quits */
export function stopAllSimulators(wait = false) {
    ++stops;
    simulators.forEach((simulator) => simulator.stop(wait));
    simulators.clear();
}
