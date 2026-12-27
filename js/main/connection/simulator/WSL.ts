import {execFile} from "child_process";
import {ConnectionTarget} from "../../../common/ConnectionConfig";
import {isSimulatorType} from "../../../common/constants";

/*
 * Simulated coils need WSL (Windows Subsystem for Linux) with a Linux system in it on Windows: the simulator is a
 * POSIX program (Simulator.ts). The connect screen asks for this when it opens; until the answer is there, and if
 * WSL doesn't answer in time, simulated coils stay available (starting one then says what is wrong).
 * "wsl --list" only reads the list of installed systems, it starts none of them (well below 0.1 s).
 *
 * For tests: TT_TEST_NO_WSL=1 behaves like a PC without WSL.
 */

const LIST_TIMEOUT_MS = 10_000;

// undefined: not known (yet)
let usable: boolean | undefined;
let running: Promise<boolean | undefined> | undefined;

function listSystems(): Promise<string[] | undefined> {
    return new Promise((resolve) => {
        const child = execFile('wsl.exe', ['--list', '--quiet'], {
            encoding: 'utf8', env: {...process.env, WSL_UTF8: '1'}, timeout: LIST_TIMEOUT_MS, windowsHide: true,
        }, (error, stdout) => {
            if (error?.killed) {
                resolve(undefined);
            } else if (error) {
                // No wsl.exe, or Windows' stand-in for it, which only explains how to install WSL
                resolve([]);
            } else {
                // Older versions print UTF-16 whatever WSL_UTF8 says
                resolve(stdout.replace(/[\0\ufeff]/g, '').split(/\r?\n/).map((line) => line.trim()).filter((l) => l));
            }
        });
        child.stdin?.end();
    });
}

/** Looks (again) whether simulated coils can run here; undefined if that could not be found out */
export function checkSimulatorPlatform(): Promise<boolean | undefined> {
    if (process.env.TT_TEST_NO_WSL === '1') {
        usable = false;
    } else if (process.platform !== 'win32') {
        usable = true;
    } else {
        running ??= listSystems().then((systems) => {
            running = undefined;
            // Docker's own systems have no shell to run a program in
            usable = systems?.some((name) => !/^docker-desktop/i.test(name));
            return usable;
        });
        return running;
    }
    return Promise.resolve(usable);
}

/** Is one of these a simulated coil that can't run here, as far as known? */
export function needsMissingWSL(targets: ConnectionTarget[]): boolean {
    return usable === false && targets.some((target) => isSimulatorType(target.type));
}
