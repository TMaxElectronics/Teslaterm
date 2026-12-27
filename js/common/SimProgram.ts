/*
 * Where the UD3 simulator program of a "Simulated Coil" is, and how it is started. The simulator is a POSIX program:
 * on Windows it runs in WSL (the one Teslaterm builds is a Linux program in a Windows folder, which WSL starts from
 * there). There the program can be given as
 * - a path in the WSL files as Windows shows them (\\wsl.localhost\<distribution>\home\...; also \\wsl$\...), which is
 *   what the file dialog returns: it names the distribution too,
 * - a Windows path (D:\...), converted with wslpath in the default distribution,
 * - a Linux path (/home/... or ~/...), in the default distribution (or the one saved with older coil settings).
 */

export interface SimProgramLocation {
    // Started through WSL
    wsl: boolean;
    // WSL distribution, '' for the default one
    distro: string;
    // The path to start: a Linux path, or (Windows path in WSL) the Windows path, converted in WSL
    path: string;
    // path is a Windows path that WSL has to convert
    windowsPath: boolean;
}

const WSL_UNC = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(.*)$/i;
const DRIVE_PATH = /^[a-z]:[\\/]/i;

export function locateSimProgram(program: string, windows: boolean, legacyDistro = ''): SimProgramLocation {
    const trimmed = program.trim();
    if (!windows) {
        return {distro: '', path: trimmed, windowsPath: false, wsl: false};
    }
    const unc = WSL_UNC.exec(trimmed);
    if (unc) {
        return {distro: unc[1], path: unc[2].replace(/\\/g, '/') || '/', windowsPath: false, wsl: true};
    }
    if (DRIVE_PATH.test(trimmed)) {
        return {distro: '', path: trimmed, windowsPath: true, wsl: true};
    }
    return {distro: legacyDistro.trim(), path: trimmed, windowsPath: false, wsl: true};
}

/** The simulator Teslaterm builds itself (main/connection/simulator/SimBuild.ts), for the connect screen */
export interface SimBuildState {
    // The UD3 firmware source it is built from ('' if none was found)
    source: string;
    // Why the source can't be used
    sourceProblem?: string;
    // undefined: not looked yet
    built: boolean | undefined;
    // ISO time of the last build in this run of Teslaterm
    builtAt?: string;
    // While building: what it is doing
    building?: string;
    // Why the last build failed
    error?: string;
    // What the simulator that is built was made from
    info?: SimBuildInfo;
    // Built from the source folder in use, and that source changed since
    sourceChanged?: boolean;
    // The newest release of the UD3 firmware Teslaterm knows of (version without "v")
    latestRelease?: string;
}

/** What a simulator built by Teslaterm was made from (kept next to it as build-info.json) */
export interface SimBuildInfo {
    // release: from the UD3 firmware's releases on GitHub; folder: a UD3 source folder on this PC
    kind: 'release' | 'folder';
    // The firmware version: the release's, or the release the folder's source is based on
    version: string;
    // The version as the simulated UD3 reports it ("3.1.0 (release, abc1234)", "custom, based on 3.0.1 (...)")
    description: string;
    folder?: string;
    // The release's ready program, not built here
    downloaded?: boolean;
    // Fingerprint of the folder's source files, to notice changes. Missing: built by an older Teslaterm
    sourceHash?: string;
    // ISO time
    builtAt: string;
}

/** For the connect screen: how the chosen program will run */
export function describeSimProgram(program: string, windows: boolean, legacyDistro = ''): string {
    const location = locateSimProgram(program, windows, legacyDistro);
    if (!location.wsl) {
        return '';
    }
    const where = location.distro ? `WSL (${location.distro})` : 'WSL (default distribution)';
    return location.windowsPath ?
        `Runs in ${where}, from the Windows folder.` :
        `Runs in ${where}: ${location.path}`;
}
