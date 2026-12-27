import {createHash} from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
    ENGINE_MANIFEST,
    EngineVMSFormat,
    fixEngineChoice,
    FixedEngine,
    KNOWN_ENGINE_ABIS,
    PreviewEngineChoice,
    PreviewEngineInfo,
} from "../../common/PreviewEngines";
import {FEATURE_VMS_DELAY_BLOCK, FEATURE_VMS_RANGE_SCALE} from "../../common/constants";
import {getUIConfig} from "../UIConfigHandler";
import {getStoredEngine, MAX_ENGINE_BYTES, MAX_MANIFEST_BYTES, storedReleases} from "./EngineStore";

/*
 * The option "Preview engine" (AdvancedOptions.previewEngine): one engine for every coil's twin and the VMS editor's
 * preview, for example one built from a custom firmware (UD3 repository, preview/build.js).
 *
 * The file is checked before it is used, and again when it changed: its size, that it is WebAssembly, and the version
 * of its interface, which the engine itself reports. The ud3synth.json next to it says which firmware it is, if its
 * checksum is the file's (else it belongs to another build). Running it is the audio worklet's last check: an engine
 * that fails there is not used again until the file or the option changes.
 */

export const BUILT_IN_TEXT = 'the built-in engine';

const CURRENT_VMS: EngineVMSFormat = {delayBlock: true, rangeScale: true};

export interface FixedEngineResult {
    // undefined: automatic, or it can't be used
    engine?: FixedEngine;
    // Firmware it was built from, if known
    description?: string;
    // Why it can't be used, starting with its name
    problem?: string;
}

interface CheckedFile {
    stamp: string;
    description?: string;
    problem?: string;
    vms: EngineVMSFormat;
}

// The last check of each file
const checked = new Map<string, CheckedFile>();
// Files that failed in the audio worklet: their stamp then
const broken = new Map<string, string>();

/** Asks the engine for its interface version, without anything it could reach (every import does nothing) */
function abiOf(wasm: Buffer): number | undefined {
    const module = new WebAssembly.Module(new Uint8Array(wasm));
    const imports: WebAssembly.Imports = {};
    for (const {module: from, name, kind} of WebAssembly.Module.imports(module)) {
        if (kind === 'function') {
            (imports[from] ??= {})[name] = () => 0;
        }
    }
    const abi = new WebAssembly.Instance(module, imports).exports.ud3synth_abi_version;
    return typeof abi === 'function' ? abi() : undefined;
}

/** The description next to the engine, if it is about exactly this file */
function readManifest(file: string, wasm: Buffer): any {
    try {
        const manifestFile = path.join(path.dirname(file), ENGINE_MANIFEST);
        if (fs.statSync(manifestFile).size > MAX_MANIFEST_BYTES) {
            return undefined;
        }
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        return manifest?.sha256 === createHash('sha256').update(wasm).digest('hex') ? manifest : undefined;
    } catch (e) {
        return undefined;
    }
}

function checkFile(file: string): CheckedFile {
    let stamp = '';
    try {
        const stat = fs.statSync(file);
        stamp = `${stat.mtimeMs} ${stat.size}`;
        const known = checked.get(file);
        if (known?.stamp === stamp) {
            return known;
        }
        const result: CheckedFile = {stamp, vms: CURRENT_VMS};
        checked.set(file, result);
        if (!stat.isFile() || stat.size > MAX_ENGINE_BYTES) {
            result.problem = 'is not a preview engine';
            return result;
        }
        const wasm = fs.readFileSync(file);
        let abi: number | undefined;
        try {
            abi = abiOf(wasm);
        } catch (e) {
            console.warn(`Preview engine ${file}:`, e);
            result.problem = 'is not a working preview engine';
            return result;
        }
        if (!KNOWN_ENGINE_ABIS.includes(abi)) {
            result.problem = abi === undefined ? 'is not a preview engine this Teslaterm knows' :
                `has interface version ${abi}, which this Teslaterm doesn't know`;
            return result;
        }
        const manifest = readManifest(file, wasm);
        if (typeof manifest?.description === 'string') {
            result.description = manifest.description.slice(0, 100);
        }
        if (manifest?.features && typeof manifest.features === 'object') {
            result.vms = {
                delayBlock: manifest.features[FEATURE_VMS_DELAY_BLOCK] === '1',
                rangeScale: manifest.features[FEATURE_VMS_RANGE_SCALE] === '1',
            };
        }
        return result;
    } catch (e) {
        checked.delete(file);
        return {problem: e?.code === 'ENOENT' ? 'is not there any more' : 'can\'t be read', stamp, vms: CURRENT_VMS};
    }
}

function resolve(choice: PreviewEngineChoice | undefined): FixedEngineResult {
    if (!choice) {
        return {};
    } else if (choice.mode === 'builtIn') {
        return {engine: {stamp: '', text: BUILT_IN_TEXT, vms: CURRENT_VMS}};
    }
    const release = choice.mode === 'release';
    const name = release ? `The UD3 ${choice.version} engine` : path.basename(choice.file);
    const file = release ? getStoredEngine({version: choice.version})?.file : choice.file;
    if (!file) {
        return {problem: `${name} is not on this PC`};
    }
    const result = checkFile(file);
    const failure = broken.get(file);
    const problem = result.problem ??
        (failure === result.stamp ? 'does not work' : undefined);
    if (problem) {
        return {description: result.description, problem: `${name} ${problem}`};
    }
    const text = release ? `the UD3 ${choice.version} engine` : `the engine from ${name}`;
    return {description: result.description, engine: {file, stamp: result.stamp, text, vms: result.vms}};
}

/** The engine set for everything, as it is right now */
export function getFixedEngine(): FixedEngineResult {
    return resolve(fixEngineChoice(getUIConfig().syncedConfig.advancedOptions.previewEngine));
}

/** For the option: a choice that is not (yet) saved */
export function describeEngineChoice(choice: PreviewEngineChoice | undefined): PreviewEngineInfo {
    const {description, problem} = resolve(fixEngineChoice(choice));
    return {choice: JSON.stringify(choice ?? null), description, problem, releases: storedReleases()};
}

export function markFixedEngineBroken(file: string) {
    broken.set(file, checkFile(file).stamp);
}

export function forgetBrokenFixedEngines() {
    broken.clear();
}
