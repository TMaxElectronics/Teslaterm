import {createHash} from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
    checkEngineManifest,
    ENGINE_MANIFEST,
    ENGINE_WASM,
    EngineRequest,
    isReleaseNumber,
    PreviewEngineFile,
} from "../../common/PreviewEngines";
import {compareVersions, FIRMWARE_REPO, parseRepo, repoText} from "../../common/UpdateTypes";
import {userDataFolder} from "../DataFolder";
import {getUpdateMemory} from "../UIConfigHandler";
import {downloadReleaseAsset, fetchReleases, UpdateRequestError} from "../updates/GitHub";

/*
 * The preview engines of UD3 firmware releases on this PC (common/PreviewEngines.ts): downloaded once per release from
 * the UD3 repository's release on github.com (GitHub.ts: https, GitHub's hosts only, size limits) and kept in
 * <user data>/preview-engines/<owner>_<name>/<version>/.
 *
 * An engine is only used if its manifest names this release, the coil's commit and a known interface, and its SHA-256
 * is the manifest's; that is checked at the download and again whenever a twin is about to use it. The file is only ever
 * run as WebAssembly in the preview's audio worklet, where it can't reach anything but its own memory.
 *
 * Nothing waits for this: until (or if never) an engine is there, the built-in one plays. With the online checks
 * switched off only the engines that are already here are used.
 */

export const MAX_MANIFEST_BYTES = 64 * 1024;
// An engine is about 0.12 MB
export const MAX_ENGINE_BYTES = 4 * 1024 * 1024;
// After a failed try: offline, or anything else (a release without an engine; GitHub attaches it some minutes after the
// release is published)
const RETRY_OFFLINE_MS = 2 * 60_000;
const RETRY_MS = 15 * 60_000;

const retryAt = new Map<string, number>();
const running = new Map<string, Promise<boolean>>();
// Engines that did not work in the audio worklet, until Teslaterm is started again
const broken = new Set<string>();

function firmwareRepo() {
    return parseRepo(getUpdateMemory().firmwareRepo, FIRMWARE_REPO);
}

/** wanted.version consists of numbers and dots only (exactRelease) */
function engineFolder(wanted: EngineRequest) {
    const repo = firmwareRepo();
    return userDataFolder('preview-engines', `${repo.owner}_${repo.repo}`.toLowerCase(), wanted.version);
}

/** Does the file fit the manifest, and the manifest the coil? The problem in words, or undefined */
function findProblem(manifestText: string, wasm: Buffer, wanted: EngineRequest): string | undefined {
    const manifest = checkEngineManifest(manifestText, wanted);
    if (typeof manifest === 'string') {
        return manifest;
    }
    if (wasm.length !== manifest.size || createHash('sha256').update(wasm).digest('hex') !== manifest.sha256) {
        return 'the file does not match its checksum';
    }
    return undefined;
}

/** The releases whose engine is on this PC, newest first */
export function storedReleases(): string[] {
    try {
        return fs.readdirSync(path.dirname(engineFolder({version: '0'})))
            .filter((version) => isReleaseNumber(version) && getStoredEngine({version}))
            .sort((a, b) => compareVersions(b, a));
    } catch (e) {
        // No engine was downloaded yet
        return [];
    }
}

/** The engine of a release if it is on this PC and in order (reads and checks about 0.12 MB) */
export function getStoredEngine(wanted: EngineRequest | undefined): PreviewEngineFile | undefined {
    if (!wanted) {
        return undefined;
    }
    const folder = engineFolder(wanted);
    const file = path.join(folder, ENGINE_WASM);
    if (broken.has(file) || !fs.existsSync(file)) {
        return undefined;
    }
    try {
        const problem = findProblem(fs.readFileSync(path.join(folder, ENGINE_MANIFEST), 'utf8'),
            fs.readFileSync(file), wanted);
        if (problem) {
            console.warn(`Preview engine ${file} not used: ${problem}`);
            return undefined;
        }
        return {file, version: wanted.version};
    } catch (e) {
        console.warn(`Preview engine ${file} not used:`, e);
        return undefined;
    }
}

async function download(wanted: EngineRequest) {
    const repo = firmwareRepo();
    const release = (await fetchReleases(repo)).find((r) => compareVersions(r.version, wanted.version) === 0);
    const find = (name: string) => release?.assets.find((asset) => asset.name === name);
    const manifestAsset = find(ENGINE_MANIFEST);
    const wasmAsset = find(ENGINE_WASM);
    if (!manifestAsset || !wasmAsset) {
        throw new UpdateRequestError(`${repoText(repo)} has no preview engine for release ${wanted.version}`);
    }
    // The description first: an engine that can't be used isn't downloaded
    const manifestText = (await downloadReleaseAsset(manifestAsset, repo, MAX_MANIFEST_BYTES)).toString('utf8');
    const manifest = checkEngineManifest(manifestText, wanted);
    if (typeof manifest === 'string') {
        throw new UpdateRequestError(manifest);
    }
    const wasm = await downloadReleaseAsset(wasmAsset, repo, MAX_ENGINE_BYTES);
    const problem = findProblem(manifestText, wasm, wanted);
    if (problem) {
        throw new UpdateRequestError(problem);
    }
    const folder = engineFolder(wanted);
    await fs.promises.mkdir(path.dirname(folder), {recursive: true});
    const staging = await fs.promises.mkdtemp(folder + '.download-');
    try {
        await fs.promises.writeFile(path.join(staging, ENGINE_WASM), wasm);
        await fs.promises.writeFile(path.join(staging, ENGINE_MANIFEST), manifestText);
        await fs.promises.rm(folder, {force: true, recursive: true});
        await fs.promises.rename(staging, folder);
    } finally {
        await fs.promises.rm(staging, {force: true, recursive: true}).catch(() => undefined);
    }
    console.log(`Preview engine of UD3 firmware ${wanted.version} downloaded to ${folder}`);
}

/** Gets the engine of a release if it isn't here yet. Never fails; true if getStoredEngine may have a new answer */
export async function fetchEngine(wanted: EngineRequest): Promise<boolean> {
    const folder = engineFolder(wanted);
    if (getStoredEngine(wanted) || broken.has(path.join(folder, ENGINE_WASM))) {
        return false;
    }
    const key = `${folder} ${wanted.commit}`;
    if (!running.has(key)) {
        if (getUpdateMemory().enabled === false || Date.now() < (retryAt.get(key) ?? 0)) {
            return false;
        }
        running.set(key, download(wanted).then(() => true, (e) => {
            const offline = e instanceof UpdateRequestError && e.kind === 'offline';
            retryAt.set(key, Date.now() + (offline ? RETRY_OFFLINE_MS : RETRY_MS));
            console.log(`No preview engine for UD3 firmware ${wanted.version}:`, e instanceof Error ? e.message : e);
            return false;
        }).finally(() => running.delete(key)));
    }
    return running.get(key);
}

/** The engine did not start or kept failing: not used again until Teslaterm is started again */
export function markEngineBroken(file: string) {
    broken.add(file);
}
