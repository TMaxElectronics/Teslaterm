import {SimConnectionOptions} from "./SingleConnectionOptions";

/*
 * Where the UD3 simulator program of a "Simulated Coil" is, and how it is started. The simulator is a POSIX program:
 * on Windows it runs in WSL (those Teslaterm gets or builds are Linux programs in a Windows folder, which WSL starts
 * from there). There the program can be given as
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

/** A simulator Teslaterm gets or builds: the one of a UD3 firmware release, or built from a UD3 source folder */
export type SimChoice = {kind: 'release', version: string} | {kind: 'folder', folder: string};

export function simChoiceKey(choice: SimChoice): string {
    return choice.kind === 'release' ? `release:${choice.version}` : `folder:${choice.folder}`;
}

/** The simulators Teslaterm has or can get (main/connection/simulator/SimBuild.ts), for the connect screen */
export interface SimState {
    // UD3 releases that have a simulator for Teslaterm, newest first (without "v")
    releases: Array<{version: string, downloaded: boolean}>;
    // The list from GitHub was not tried yet
    loading: boolean;
    // Why only the downloaded releases are listed: the list could not be loaded, or online checks are switched off
    listProblem?: 'offline' | 'off';
    // The source folders asked about
    folders: {[folder: string]: SimFolderState};
    // A UD3 source folder to start with ('' if none is known)
    defaultFolder: string;
    // Simulators being made ready (what is being done) or that could not be (why), by simChoiceKey
    jobs: {[key: string]: {building?: string, error?: string}};
}

export interface SimFolderState {
    // The simulator built from it, if there is one
    info?: SimBuildInfo;
    // The source changed since then
    changed?: boolean;
    // Why nothing can be built from it
    problem?: string;
}

/** What there is to say about the list of releases; undefined if it is complete */
export function describeReleaseList(state: SimState): string | undefined {
    if (state.loading) {
        return undefined;
    }
    const empty = state.releases.length === 0;
    switch (state.listProblem) {
        case 'offline':
            return empty ? 'The UD3 releases could not be loaded: check the internet or choose "Build from source".' :
                'The UD3 releases could not be loaded, so only downloaded ones are listed.';
        case 'off':
            return empty ? 'Online checks are off: switch them on with "Updates…" or choose "Build from source".' :
                'Online checks are off ("Updates…"), so only downloaded releases are listed.';
        default:
            return empty ? 'No UD3 release has a simulator yet: choose "Build from source".' : undefined;
    }
}

/** Why this coil's simulator can't be used, as far as known; undefined if nothing speaks against it */
export function getSimProblem(options: SimConnectionOptions, state: SimState, windows: boolean): string | undefined {
    if (options.ownProgram) {
        return windows && isWindowsProgram(options.program) ? NO_WINDOWS_PROGRAM : undefined;
    } else if (options.simSource === 'folder') {
        const folder = state.folders[options.sourceFolder.trim()];
        return folder?.info ? undefined : folder?.problem;
    }
    return options.release || state.releases.length > 0 ? undefined : describeReleaseList(state);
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

const NO_WINDOWS_PROGRAM = 'Choose the Linux program ud3sim (it runs in WSL), not a Windows .exe.';

/** There is no simulator for Windows itself */
function isWindowsProgram(program: string) {
    return /\.exe$/i.test(program.trim());
}

/** For the connect screen: how the chosen program will run */
export function describeSimProgram(program: string, windows: boolean, legacyDistro = ''): string {
    const location = locateSimProgram(program, windows, legacyDistro);
    if (!location.wsl) {
        return '';
    }
    if (isWindowsProgram(program)) {
        return NO_WINDOWS_PROGRAM;
    }
    const where = location.distro ? `WSL (${location.distro})` : 'WSL (default distribution)';
    return location.windowsPath ?
        `Runs in ${where}, from the Windows folder.` :
        `Runs in ${where}: ${location.path}`;
}
