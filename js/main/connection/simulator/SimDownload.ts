import {execFile} from "child_process";
import {createHash} from "crypto";
import {compareVersions, ReleaseInfo, RepoName} from "../../../common/UpdateTypes";
import {downloadReleaseAsset, UpdateRequestError} from "../../updates/GitHub";
import {zigArch} from "./ZigCompiler";

/*
 * The ready simulator of a UD3 firmware release: the UD3 repository's workflow (.github/workflows/simulator.yml) attaches
 * one program per kind of computer (ud3sim-<target>) with a description (ud3sim-<target>.json) to each release. They are
 * built with the compiler and options of SimBuild.ts and are only attached after they were started and answered.
 *
 * A program is only used if its description names this release and this target, its size and SHA-256 are the ones
 * written there, and it really is a program for this kind of computer.
 */

const MAX_MANIFEST_BYTES = 64 * 1024;
// About 0.3 MB
const MAX_PROGRAM_BYTES = 16 * 1024 * 1024;
const WSL_TIMEOUT_MS = 30_000;

export interface ReadySimulator {
    program: Buffer;
    commit: string;
}

/**
 * The processor the simulator runs on, by Zig's name (x86_64, aarch64): on Windows the one of the Linux system in WSL.
 * undefined: another one
 */
export function simulatorArch(): Promise<string | undefined> {
    if (process.platform !== 'win32') {
        return Promise.resolve(zigArch());
    }
    return new Promise((resolve) => {
        // (The first start of WSL can take a while.) Without an answer: the one of this PC
        execFile('wsl.exe', ['-e', 'uname', '-m'], {timeout: WSL_TIMEOUT_MS, windowsHide: true}, (error, stdout) => {
            const machine = error ? '' : stdout.toString().trim();
            resolve(!machine ? zigArch() : ({aarch64: 'aarch64', x86_64: 'x86_64'} as {[m: string]: string})[machine]);
        });
    });
}

/** Why this isn't a program for that target, or undefined */
function wrongProgram(program: Buffer, target: string): string | undefined {
    const [arch, system] = target.split('-');
    if (program.length < 64) {
        return 'it is not a program';
    } else if (system === 'macos') {
        const cpu = {aarch64: 0x0100000c, x86_64: 0x01000007}[arch];
        return program.readUInt32LE(0) === 0xfeedfacf && program.readUInt32LE(4) === cpu ? undefined :
            `it is not a macOS program for ${arch}`;
    }
    const machine = {aarch64: 183, x86_64: 62}[arch];
    return program.readUInt32BE(0) === 0x7f454c46 && program.readUInt16LE(18) === machine ? undefined :
        `it is not a Linux program for ${arch}`;
}

function checkManifest(text: string, release: ReleaseInfo, target: string): {commit: string, size: number, sha256: string} {
    let manifest: any;
    try {
        manifest = JSON.parse(text);
    } catch (e) {
        throw new Error('its description can\'t be read');
    }
    if (manifest?.target !== target) {
        throw new Error(`it is for ${manifest?.target}, not ${target}`);
    } else if (typeof manifest.version !== 'string' || compareVersions(manifest.version, release.version) !== 0 ||
        manifest.build !== 'release' || manifest.dirty !== '0') {
        throw new Error(`it is version "${manifest.version}" (${manifest.build}), not release ${release.version}`);
    } else if (!/^[0-9a-f]{7,40}$/.test(manifest.commit) || !Number.isInteger(manifest.size) ||
        !/^[0-9a-f]{64}$/.test(manifest.sha256)) {
        throw new Error('its description is incomplete');
    }
    return manifest;
}

/**
 * Downloads the release's ready simulator for this target and checks it. undefined: the release has none, or it didn't
 * pass (the log says why). Rejects if the download itself fails (offline, cut off).
 */
export async function downloadSimulator(
    release: ReleaseInfo, repo: RepoName, target: string, onProgress: (text: string) => void,
): Promise<ReadySimulator | undefined> {
    const name = `ud3sim-${target}`;
    const find = (file: string) => release.assets.find((asset) => asset.name === file);
    const manifestAsset = find(`${name}.json`);
    const programAsset = find(name);
    if (!manifestAsset || !programAsset) {
        console.log(`UD3 release ${release.version} has no ready simulator for ${target}`);
        return undefined;
    }
    onProgress(`Downloading the simulator of release ${release.version}…`);
    const manifestText = (await downloadReleaseAsset(manifestAsset, repo, MAX_MANIFEST_BYTES)).toString('utf8');
    try {
        const manifest = checkManifest(manifestText, release, target);
        if (programAsset.sizeBytes !== manifest.size || manifest.size > MAX_PROGRAM_BYTES) {
            throw new Error('it does not have the size its description says');
        }
        const program = await downloadReleaseAsset(programAsset, repo, MAX_PROGRAM_BYTES);
        if (createHash('sha256').update(program).digest('hex') !== manifest.sha256) {
            throw new Error('it does not match its checksum');
        }
        const problem = wrongProgram(program, target);
        if (problem) {
            throw new Error(problem);
        }
        return {commit: manifest.commit.substring(0, 7), program};
    } catch (e) {
        if (e instanceof UpdateRequestError) {
            throw e;
        }
        console.warn(`The ready simulator ${name} of UD3 release ${release.version} is not used: ${e.message}`);
        return undefined;
    }
}
