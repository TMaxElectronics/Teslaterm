import {CoilVersion, compareVersions, parseVersion} from "./UpdateTypes";

/*
 * Preview engines of UD3 firmware releases: the firmware's synth code as WebAssembly, attached to each release (UD3
 * repository, preview/README.md). A coil that runs exactly a release gets that release's engine for its PC twin; every
 * other coil the built-in one (assets/ud3synth/ud3synth.wasm). That is "Automatic"; the option "Preview engine"
 * (AdvancedOptions.previewEngine) sets one engine for everything instead (main/preview/FixedEngine.ts).
 */

export const ENGINE_WASM = 'ud3synth.wasm';
export const ENGINE_MANIFEST = 'ud3synth.json';

// Versions of the engine's interface this Teslaterm can use (also in assets/ud3synth/ud3synth-worklet.js)
export const KNOWN_ENGINE_ABIS = [1];

/** An engine on this PC that a twin can use instead of the built-in one */
export interface PreviewEngineFile {
    // Release of the firmware it was built from
    version: string;
    // Full path of the .wasm
    file: string;
}

/** The option "Preview engine"; undefined: Automatic (each coil's own) */
export type PreviewEngineChoice =
    {mode: 'builtIn'} |
    // The downloaded engine of a UD3 firmware release
    {mode: 'release', version: string} |
    // An engine built from any firmware
    {mode: 'file', file: string};

/** An engine set for everything. It plays as it is: nothing is adapted to the firmware of the coils */
export interface FixedEngine {
    // Full path of the .wasm; undefined: the built-in one
    file?: string;
    // Tells apart two versions of the same file
    stamp: string;
    // As in "Plays on the PC with ..."
    text: string;
    // How its firmware reads VMS presets (current firmware if its description doesn't say)
    vms: EngineVMSFormat;
}

export interface EngineVMSFormat {
    delayBlock: boolean;
    rangeScale: boolean;
}

/** What the option shows about a choice */
export interface PreviewEngineInfo {
    // JSON of the choice it is about
    choice: string;
    // Firmware the engine was built from, if known
    description?: string;
    // Why the engine can't be used
    problem?: string;
    // Releases whose engine is on this PC
    releases: string[];
}

/** A valid choice, or undefined (Automatic). It can come from an edited settings file */
export function fixEngineChoice(choice: any): PreviewEngineChoice | undefined {
    if (choice?.mode === 'builtIn') {
        return {mode: 'builtIn'};
    } else if (choice?.mode === 'release' && isReleaseNumber(choice.version)) {
        return {mode: 'release', version: choice.version};
    } else if (choice?.mode === 'file' && typeof choice.file === 'string' && choice.file) {
        return {file: choice.file, mode: 'file'};
    }
    return undefined;
}

/** Only numbers and dots: it is a folder name */
export function isReleaseNumber(version: any): version is string {
    return typeof version === 'string' && /^\d+(\.\d+)*$/.test(version);
}

/** What is used of ud3synth.json */
export interface EngineManifest {
    abi: number;
    version: string;
    build: string;
    commit: string;
    size: number;
    sha256: string;
}

export interface EngineRequest {
    version: string;
    // Short commit ID, if the coil reports it
    commit?: string;
}

/**
 * The release a coil runs exactly: not a custom build, nothing changed, not ahead of its tag. undefined for everything
 * else (also firmware from before version numbers): those use the built-in engine
 */
export function exactRelease(version: CoilVersion | undefined): EngineRequest | undefined {
    if (!version?.fwVersion || version.fwBuild !== 'release' || version.fwDirty || (version.fwAhead ?? 0) > 0) {
        return undefined;
    }
    // Only numbers and dots: it becomes a folder name
    return {commit: version.fwCommit, version: parseVersion(version.fwVersion).join('.').replace(/\.0$/, '')};
}

/** The manifest if it describes the wanted engine and this Teslaterm can use it, else why not */
export function checkEngineManifest(text: string, wanted: EngineRequest): EngineManifest | string {
    let manifest: any;
    try {
        manifest = JSON.parse(text);
    } catch (e) {
        return 'its description can\'t be read';
    }
    if (!KNOWN_ENGINE_ABIS.includes(manifest?.abi)) {
        return `its interface ${manifest?.abi} is not one this Teslaterm knows (${KNOWN_ENGINE_ABIS.join(', ')})`;
    }
    if (compareVersions(manifest.version, wanted.version) !== 0 || manifest.build !== 'release') {
        return `it is for firmware "${manifest.version}" (${manifest.build})`;
    }
    if (typeof manifest.commit !== 'string' || typeof manifest.size !== 'number' ||
        !/^[0-9a-f]{64}$/.test(manifest.sha256)) {
        return 'its description is incomplete';
    }
    const [a, b] = [manifest.commit, wanted.commit].map((commit) => (commit ?? '').toLowerCase());
    // Short commit IDs can have different lengths
    if (b && !a.startsWith(b) && !(a && b.startsWith(a))) {
        return `it was built from commit ${a}, the coil's firmware from ${b}`;
    }
    return manifest;
}
