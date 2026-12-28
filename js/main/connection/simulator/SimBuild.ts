import {execFile, spawn} from "child_process";
import {createHash} from "crypto";
import fs from "fs";
import JSZip from "jszip";
import os from "os";
import path from "path";
import {
    describeReleaseList, getSimProblem, SimBuildInfo, SimChoice, simChoiceKey, SimFolderState, SimState,
} from "../../../common/SimProgram";
import {sleep} from "../../../common/helper";
import {SimConnectionOptions} from "../../../common/SingleConnectionOptions";
import {FIRMWARE_REPO, isNewer, parseRepo, ReleaseInfo, RepoName, repoText} from "../../../common/UpdateTypes";
import {ipcs} from "../../ipc/IPCProvider";
import {getSimSourceFolder, getUpdateMemory, setSimSourceFolder} from "../../UIConfigHandler";
import {
    downloadSourceZip,
    fetchReleases,
    fetchRepoTree,
    parseGitHubRepoURL,
    UpdateRequestError,
} from "../../updates/GitHub";
import {downloadSimulator, simulatorArch} from "./SimDownload";
import {
    adoptOldSimulator, choiceFolder, choiceProgram, downloadedReleases, findSourceFolder, infoFile, isUD3Source, readInfo,
} from "./SimStore";
import {findZig, zigArch, zigEnvironment} from "./ZigCompiler";

/*
 * The simulators Teslaterm gets or builds for "Simulated Coil": the UD3 firmware built as a program for the PC. The coil's
 * settings choose one (common/SimProgram.ts, SimChoice):
 *
 * - A UD3 firmware release on GitHub (the repository the firmware update check uses; https only). It is fetched when a
 *   coil with it connects and it isn't here yet: if the release has a ready simulator for this kind of computer, that is
 *   downloaded and checked (SimDownload.ts), otherwise it is built from the release's source code (the release's own
 *   files plus the small repositories it includes, each at exactly the version the release names).
 *   Only releases that have a simulator are offered (hasSimulator).
 * - A UD3 source folder on this PC. It is only read. Built when a coil with it connects and it wasn't built yet, and with
 *   the button "Rebuild".
 *
 * Building happens in Teslaterm's user data folder (SimStore.ts): the source is copied or unpacked there and compiled
 * with Zig (ZigCompiler.ts; downloaded once, nothing has to be installed). No make and no shell: the list of files and
 * the compiler options are read from the simulator's Makefile. The simulator is a POSIX program, so on Windows a Linux
 * program is built, which Simulator.ts starts in WSL (WSL itself has to be installed there; it needs no compiler or other
 * tools inside). build-info.json next to the program says what it was built from; a failed build leaves the simulator
 * that was there untouched. For a folder it also has a fingerprint of the source files: when they change, the coil's
 * settings say so (it is never rebuilt by itself).
 */

const MAX_SOURCE_ZIP_BYTES = 200 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_UNPACKED_FILES = 6000;
const MAX_SUBMODULES = 12;
// The simulator options this Teslaterm starts it with came with this file
const NEEDED_FILE = 'simulator/sim_config.h';
// The last UD3 release without that file: older ones never have a simulator for Teslaterm
const LAST_WITHOUT_SIMULATOR = '3.0.1';
// The list of releases is looked up again after this time; after a failure, and after one that is not just "offline"
const LIST_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const RETRY_LIMITED_MS = 15 * 60 * 1000;
// Releases without a ready simulator whose list of files is looked at (one request each, once)
const MAX_TREE_CHECKS = 5;

function firmwareRepo(): RepoName {
    return parseRepo(getUpdateMemory().firmwareRepo, FIRMWARE_REPO);
}

type Say = (text: string) => void;

const state: SimState = {defaultFolder: '', folders: {}, jobs: {}, loading: true, releases: []};
// What is being made ready, by simChoiceKey
const jobs = new Map<string, Promise<void>>();
let lastJob: Promise<void> = Promise.resolve();
// Told what a running build is doing (coils that wait for it), by simChoiceKey
const progressListeners = new Map<string, Set<Say>>();

function sendState() {
    ipcs?.connectionUI?.sendSimState(state);
}

/** A build problem with a text for the user */
class BuildError extends Error {
}

// ---- The source folder on this PC ----

function sourceProblem(folder: string): string | undefined {
    if (!folder || !isUD3Source(folder)) {
        return 'This is not a UD3 source folder: choose the top folder of the UD3 repository.';
    }
    return fs.existsSync(path.join(folder, ...NEEDED_FILE.split('/'))) ? undefined :
        'This UD3 source is too old for Teslaterm\'s simulator: update it or choose a newer one.';
}

function git(folder: string, args: string[]): Promise<string | undefined> {
    return new Promise((resolve) => {
        // ("git status" would otherwise write to the repository)
        execFile('git', ['--no-optional-locks', '-C', folder, ...args], {timeout: 15_000, windowsHide: true}, (error, stdout) =>
            resolve(error ? undefined : stdout.toString().trim()));
    });
}

interface SourceVersion {
    version: string;
    build: 'release' | 'custom';
    commit: string;
    ahead: string;
    dirty: string;
    description: string;
}

function baseVersion(root: string): string {
    try {
        const text = fs.readFileSync(path.join(root, 'common', 'ud3core', 'version_base.h'), 'utf8');
        return /^#define UD3_FW_BASE_VERSION "([^"]*)"/m.exec(text)?.[1] || 'unknown';
    } catch (e) {
        return 'unknown';
    }
}

/** The version of a source folder, by the rules of the firmware's own tools/version/gen_version script */
async function folderVersion(folder: string): Promise<SourceVersion> {
    const result: SourceVersion = {
        ahead: 'unknown', build: 'custom', commit: 'unknown', description: '', dirty: 'unknown',
        version: baseVersion(folder),
    };
    const parts: string[] = [];
    const commit = fs.existsSync(path.join(folder, '.git')) ?
        await git(folder, ['rev-parse', '--short=7', 'HEAD']) : undefined;
    if (commit) {
        result.commit = commit;
        const status = await git(folder, ['status', '--porcelain', '--untracked-files=no']);
        if (status !== undefined) {
            result.dirty = status === '' ? '0' : '1';
        }
        const described = await git(folder,
            ['describe', '--tags', '--long', '--match', 'v[0-9]*', '--match', '[0-9]*', 'HEAD']);
        const match = /^(.*)-(\d+)-g[0-9a-f]+$/.exec(described || '');
        if (match && /^\d+(\.\d+){0,3}$/.test(match[1].replace(/^v/, ''))) {
            result.version = match[1].replace(/^v/, '');
            result.ahead = match[2];
            parts.push('+' + result.ahead);
        }
        parts.push(commit);
        if (result.dirty === '1') {
            parts.push('modified');
        }
    } else {
        parts.push('no git information');
    }
    result.description = `custom, based on ${result.version} (${parts.join(', ')})`;
    return result;
}

/** The two headers the firmware's version script writes before a build (common/ud3core/version_info.h reads them) */
async function writeVersionHeaders(root: string, version: SourceVersion) {
    const folder = path.join(root, 'common', 'ud3core');
    if (!fs.existsSync(folder)) {
        return;
    }
    const clean = (text: string) => text.replace(/["\\\r\n]/g, '');
    await fs.promises.writeFile(path.join(folder, 'version_gen.h'), [
        '/* Written by Teslaterm for its simulator build, like tools/version/gen_version does. */',
        '#ifndef VERSION_GEN_H',
        '#define VERSION_GEN_H',
        `#define UD3_FW_VERSION "${clean(version.version)}"`,
        `#define UD3_FW_BUILD "${clean(version.build)}"`,
        `#define UD3_FW_COMMIT "${clean(version.commit)}"`,
        `#define UD3_FW_AHEAD "${clean(version.ahead)}"`,
        `#define UD3_FW_DIRTY "${clean(version.dirty)}"`,
        `#define UD3_FW_DESCRIPTION "${clean(version.description)}"`,
        '#endif',
        '',
    ].join('\n'));
    const now = new Date();
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][now.getMonth()];
    const two = (n: number) => String(n).padStart(2, '0');
    await fs.promises.writeFile(path.join(folder, 'version_time.h'), [
        '/* Written by Teslaterm for its simulator build: one build time for the whole build. */',
        '#ifndef VERSION_TIME_H',
        '#define VERSION_TIME_H',
        `#define UD3_BUILD_DATE "${month} ${String(now.getDate()).padStart(2, ' ')} ${now.getFullYear()}"`,
        `#define UD3_BUILD_TIME "${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}"`,
        '#endif',
        '',
    ].join('\n'));
}

const SOURCE_PARTS = ['common', 'simulator'];

/** Not part of what the simulator is built from: git history, build output and EEPROM files. relative: to the source */
function isSkippedSource(relative: string) {
    const parts = relative.split(path.sep);
    const name = parts[parts.length - 1];
    return name === '.git' || relative === path.join('common', 'binary') ||
        relative === path.join('simulator', 'build') ||
        (parts[0] === 'simulator' && parts.length === 2 && (/\.data$/.test(name) || name === 'eeprom.txt'));
}

/** Copies what the simulator is built from (not the PSoC projects either) */
async function copyFolderSource(source: string, target: string) {
    for (const part of SOURCE_PARTS) {
        await fs.promises.cp(path.join(source, part), path.join(target, part), {
            filter: (from) => !isSkippedSource(path.relative(source, from)),
            recursive: true,
        });
    }
}

/**
 * Fingerprint of the source files of a folder (names and contents of the .c and .h files and the Makefiles; about 3 MB,
 * read in well under 0.1 s). Not git's commit and "modified" state: in a source that has uncommitted changes anyway,
 * further changes would go unnoticed. The version headers are left out, every build of the firmware writes them.
 */
async function hashFolderSource(source: string): Promise<string> {
    const hash = createHash('sha256');
    const visit = async (folder: string) => {
        const entries = await fs.promises.readdir(path.join(source, folder), {withFileTypes: true});
        entries.sort((a, b) => a.name < b.name ? -1 : 1);
        for (const entry of entries) {
            const relative = path.join(folder, entry.name);
            if (isSkippedSource(relative)) {
                continue;
            }
            if (entry.isDirectory()) {
                await visit(relative);
            } else if (/(\.[ch]|^Makefile)$/i.test(entry.name) && !/^version_(gen|time)\.h$/.test(entry.name)) {
                const content = await fs.promises.readFile(path.join(source, relative));
                hash.update(`${relative.split(path.sep).join('/')}\0${content.length}\0`).update(content);
            }
        }
    };
    for (const part of SOURCE_PARTS) {
        await visit(part);
    }
    return hash.digest('hex');
}

// ---- The source of a release ----

/**
 * Unpacks the wanted files of a source zip from GitHub (everything is inside one top folder, which is left out)
 * into target. Returns the name of that top folder.
 */
async function unpackSourceZip(
    data: Buffer, target: string, wanted: (relative: string) => boolean, budget: {bytes: number, files: number},
): Promise<{top: string, zip: JSZip}> {
    const zip = await JSZip.loadAsync(data);
    let top = '';
    for (const entry of Object.values(zip.files)) {
        const slash = entry.name.indexOf('/');
        if (slash <= 0) {
            continue;
        }
        top ||= entry.name.substring(0, slash);
        const relative = entry.name.substring(slash + 1);
        if (entry.dir || !relative || !entry.name.startsWith(top + '/') || !wanted(relative)) {
            continue;
        }
        const file = path.resolve(target, ...relative.split('/'));
        if (relative.split('/').includes('..') || !file.startsWith(path.resolve(target) + path.sep)) {
            throw new BuildError('The downloaded source has a file outside its own folder, so nothing was built.');
        }
        const content = await entry.async('nodebuffer');
        budget.bytes -= content.length;
        budget.files -= 1;
        if (budget.bytes < 0 || budget.files < 0) {
            throw new BuildError('The downloaded source is larger than a UD3 firmware source can be, so nothing ' +
                'was built.');
        }
        await fs.promises.mkdir(path.dirname(file), {recursive: true});
        await fs.promises.writeFile(file, content);
    }
    return {top, zip};
}

/** .gitmodules: path -> address of the repository */
function readGitModules(text: string): Map<string, string> {
    const result = new Map<string, string>();
    for (const section of text.split(/^\s*\[submodule[^\]]*\]\s*$/m).slice(1)) {
        const modulePath = /^\s*path\s*=\s*(.+?)\s*$/m.exec(section)?.[1];
        const url = /^\s*url\s*=\s*(.+?)\s*$/m.exec(section)?.[1];
        if (modulePath && url) {
            result.set(modulePath, url);
        }
    }
    return result;
}

// The releases with a simulator, as last loaded from GitHub
let known: ReleaseInfo[] = [];
let nextListAt = 0;
let listing: Promise<void> | undefined;
// Release tag -> its source has the simulator (looked up once)
const sourceChecked = new Map<string, boolean>();

const onlineChecks = () => getUpdateMemory().enabled !== false;

/** Can the simulator of this release be used? A ready program says so; else the list of files of its source */
async function hasSimulator(release: ReleaseInfo, repo: RepoName, mayAsk: () => boolean): Promise<boolean> {
    if (release.assets.some((asset) => /^ud3sim-[\w-]+\.json$/.test(asset.name))) {
        return true;
    } else if (!isNewer(release.version, LAST_WITHOUT_SIMULATOR)) {
        return false;
    }
    const key = `${repoText(repo)} ${release.tag}`;
    if (!sourceChecked.has(key) && mayAsk()) {
        const tree = await fetchRepoTree(repo, release.tag);
        sourceChecked.set(key, tree.paths.has('simulator/Makefile') && tree.paths.has(NEEDED_FILE));
    }
    return !!sourceChecked.get(key);
}

function updateReleases() {
    const downloaded = downloadedReleases();
    const versions = [...new Set([...known.map((release) => release.version), ...downloaded])];
    state.releases = versions.sort((a, b) => isNewer(a, b) ? -1 : 1)
        .map((version) => ({downloaded: downloaded.includes(version), version}));
}

async function loadList(): Promise<void> {
    if (!onlineChecks()) {
        state.listProblem = 'off';
        state.loading = false;
        nextListAt = 0;
        return;
    }
    try {
        const repo = firmwareRepo();
        const found: ReleaseInfo[] = [];
        let asked = 0;
        for (const release of await fetchReleases(repo)) {
            if (await hasSimulator(release, repo, () => ++asked <= MAX_TREE_CHECKS)) {
                found.push(release);
            }
        }
        known = found;
        state.listProblem = undefined;
        nextListAt = Date.now() + LIST_MS;
    } catch (e) {
        console.warn('List of UD3 releases', e);
        const offline = e instanceof UpdateRequestError && e.kind === 'offline';
        nextListAt = Date.now() + (offline ? RETRY_MS : RETRY_LIMITED_MS);
        if (known.length === 0) {
            state.listProblem = 'offline';
        }
    }
    state.loading = false;
}

/** Loads the list of releases if it is due; never rejects */
function ensureList(): Promise<void> {
    if (!listing && (onlineChecks() ? Date.now() >= nextListAt : true)) {
        listing = loadList().then(() => {
            listing = undefined;
            updateReleases();
            sendState();
        });
    }
    return listing ?? Promise.resolve();
}

async function findRelease(version: string): Promise<ReleaseInfo> {
    if (!onlineChecks()) {
        throw new BuildError('Online checks are off: switch them on ("Updates…" on the connect screen) or choose ' +
            'another simulator.');
    }
    const find = () => known.find((release) => release.version === version);
    if (!find()) {
        // Says why, if GitHub can't be reached
        const release = (await fetchReleases(firmwareRepo())).find((candidate) => candidate.version === version);
        if (!release) {
            throw new BuildError(`UD3 release ${version} is not on GitHub any more: choose another simulator.`);
        }
        return release;
    }
    return find();
}

async function fetchReleaseSource(release: ReleaseInfo, target: string, say: Say): Promise<SourceVersion> {
    const repo = firmwareRepo();
    const tree = await fetchRepoTree(repo, release.tag);
    if (!tree.paths.has('simulator/Makefile') || !tree.paths.has(NEEDED_FILE)) {
        throw new BuildError(`UD3 release ${release.version} has no simulator for Teslaterm: choose another one.`);
    }
    say(`Downloading the source of release ${release.version}…`);
    const budget = {bytes: MAX_UNPACKED_BYTES, files: MAX_UNPACKED_FILES};
    const data = await downloadSourceZip(repo, `refs/tags/${release.tag}`, MAX_SOURCE_ZIP_BYTES);
    say('Unpacking the source…');
    const wanted = (relative: string) => (relative.startsWith('common/') && !relative.startsWith('common/binary/')) ||
        relative.startsWith('simulator/');
    const {top, zip} = await unpackSourceZip(data, target, wanted, budget);
    // The small repositories the firmware includes (git submodules): not part of the release's zip
    const submodules = tree.submodules.filter((module) => wanted(module.path + '/'));
    if (submodules.length > MAX_SUBMODULES) {
        throw new BuildError('The release includes more other repositories than expected, so nothing was built.');
    }
    const modulesFile = zip.file(`${top}/.gitmodules`);
    const addresses = readGitModules(modulesFile ? await modulesFile.async('string') : '');
    for (const module of submodules) {
        const moduleRepo = parseGitHubRepoURL(addresses.get(module.path) || '');
        if (!moduleRepo) {
            throw new BuildError(`The release includes "${module.path}" from outside github.com, so nothing was ` +
                'built.');
        }
        say(`Downloading ${repoText(moduleRepo)} (part of the firmware)…`);
        const moduleData = await downloadSourceZip(moduleRepo, module.sha, MAX_SOURCE_ZIP_BYTES);
        await unpackSourceZip(moduleData, path.join(target, ...module.path.split('/')), () => true, budget);
    }
    // GitHub names the zip's folder <owner>-<repository>-<commit>
    const commit = /-([0-9a-f]{7,40})$/.exec(top)?.[1].substring(0, 7) || 'unknown';
    return releaseVersion(release, commit);
}

function releaseVersion(release: ReleaseInfo, commit: string): SourceVersion {
    return {
        ahead: '0', build: 'release', commit, description: `${release.version} (release, ${commit})`, dirty: '0',
        version: release.version,
    };
}

// ---- Compiling ----

/** Files matching a path with * in its last or second last part (what the Makefile's $(wildcard ...) is used for) */
function wildcard(pattern: string): string[] {
    const dir = path.dirname(pattern);
    const base = path.basename(pattern);
    if (dir.includes('*')) {
        return wildcard(dir).flatMap((d) => fs.statSync(d).isDirectory() ? wildcard(path.join(d, base)) : []);
    }
    if (!base.includes('*')) {
        return fs.existsSync(pattern) ? [pattern] : [];
    }
    const matcher = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return fs.existsSync(dir) ?
        fs.readdirSync(dir).filter((name) => matcher.test(name)).sort().map((name) => path.join(dir, name)) : [];
}

/**
 * The simulator's Makefile as far as the build needs it: variables set with :=, = and +=, with $(wildcard ...),
 * $(abspath ...) and other variables in their values. Rules and other functions are ignored.
 */
function readMakefile(simulatorFolder: string): {[name: string]: string} {
    const variables: {[name: string]: string} = {};
    const text = fs.readFileSync(path.join(simulatorFolder, 'Makefile'), 'utf8').replace(/\r/g, '')
        .replace(/\\\n/g, ' ');
    const expand = (value: string) => {
        for (let round = 0; round < 20 && /\$[({]/.test(value); ++round) {
            value = value.replace(/\$[({]([^$(){}]*)[)}]/g, (_, inner: string) => {
                const call = /^(\w+)\s+(.*)$/.exec(inner);
                if (call?.[1] === 'wildcard') {
                    return call[2].split(/\s+/).flatMap((p) => wildcard(path.resolve(simulatorFolder, p))).join(' ');
                } else if (call?.[1] === 'abspath') {
                    return call[2].split(/\s+/).map((p) => path.resolve(simulatorFolder, p)).join(' ');
                } else if (call) {
                    return '';
                }
                return variables[inner] ?? '';
            });
        }
        return value;
    };
    for (const line of text.split('\n')) {
        const match = /^([A-Za-z_]\w*)\s*(:=|\+=|=)\s*(.*)$/.exec(line.replace(/#.*$/, '').trimEnd());
        if (match) {
            const value = expand(match[3]);
            variables[match[1]] = match[2] === '+=' ? ((variables[match[1]] || '') + ' ' + value).trim() : value;
        }
    }
    return variables;
}

function runZig(zig: string, args: string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const child = spawn(zig, args, {env: zigEnvironment(), windowsHide: true});
        try {
            // Coils may be connected already: talking to them goes first
            os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch (e) {
            // It didn't start, or is over
        }
        let output = '';
        child.stdout.on('data', (d) => output += d);
        child.stderr.on('data', (d) => output += d);
        child.on('error', (e) => reject(new BuildError(`The compiler could not be started: ${e.message}`)));
        child.on('close', (code) => code === 0 ? resolve() : reject(new BuildError(output || `exit code ${code}`)));
    });
}

async function compileTarget(): Promise<string[]> {
    // macOS: a program for this Mac. Windows and Linux: a Linux program (on Windows it runs in WSL) for the usual
    // C library of Linux systems, glibc, in a version old enough for any system still in use (2.17, from 2012).
    // Not a program that brings its own C library (musl): with that one the simulated UD3 did not answer MIN
    // transport frames (the firmware's tasks then really run on their small FreeRTOS stacks, which are too small
    // for PC code; glibc refuses stacks that small and gives each task a normal one).
    if (process.platform === 'darwin') {
        // Apple Silicon: Zig 0.13's linker stops with "UnexpectedRemainder" at 8-byte accesses the compiler makes to data
        // that is only aligned to 4; with this option it makes none
        return zigArch() === 'aarch64' ? ['-mstrict-align'] : [];
    }
    const arch = await simulatorArch();
    if (!arch) {
        throw new BuildError(`The simulator can't be built for this kind of computer (${os.arch()}).`);
    }
    return ['-target', `${arch}-linux-gnu.2.17`];
}

async function compile(root: string, work: string, program: string, say: Say): Promise<void> {
    const simulatorFolder = path.join(root, 'simulator');
    const split = (text: string | undefined) => (text || '').split(/\s+/).filter((part) => part);
    const variables = readMakefile(simulatorFolder);
    const sources = [...new Set(split(variables.SOURCE_FILES).map((file) => path.resolve(simulatorFolder, file)))]
        .filter((file) => file.endsWith('.c') && fs.existsSync(file));
    if (sources.length < 10) {
        throw new BuildError('The list of files could not be read from the simulator\'s Makefile (it is built in a ' +
            'way this Teslaterm does not know).');
    }
    const includes = split(variables.INCLUDE_DIRS).filter((flag) => flag.startsWith('-I'))
        .map((flag) => '-I' + path.resolve(simulatorFolder, flag.substring(2)));
    const noDebug = (flag: string) => !/^-g/.test(flag);
    const target = await compileTarget();
    const flags = [...target, ...split(variables.CFLAGS).filter(noDebug), '-w', ...includes];
    const zig = await findZig(say);
    const objectFolder = path.join(work, 'obj');
    await fs.promises.mkdir(objectFolder, {recursive: true});
    const objects = sources.map((file, i) => path.join(objectFolder, `${i}_${path.basename(file, '.c')}.o`));
    let next = 0;
    let done = 0;
    const failures: string[] = [];
    say(`Compiling… (0 of ${sources.length} files)`);
    const worker = async (_: unknown, index: number) => {
        // Starting a program holds Teslaterm up for a moment: not all at once, connected coils would miss their watchdog
        await sleep(index * 100);
        while (next < sources.length && failures.length === 0) {
            const i = next++;
            try {
                await runZig(zig, ['cc', ...flags, '-c', sources[i], '-o', objects[i]]);
            } catch (e) {
                const lines = String(e instanceof Error ? e.message : e).split(/\r?\n/);
                const errors = lines.filter((line) => /\berror:/.test(line)).slice(0, 4);
                // Paths in Teslaterm's build folder say nothing: from the source's top folder
                failures.push(`${path.relative(root, sources[i])}:\n` +
                    (errors.length > 0 ? errors : lines.slice(0, 4)).map((line) => line.split(root + path.sep).join(''))
                        .join('\n'));
            }
            done++;
            if (done % 4 === 0 || done === sources.length) {
                say(`Compiling… (${done} of ${sources.length} files)`);
            }
        }
    };
    await Promise.all(Array.from({length: Math.max(1, Math.min(8, os.cpus().length - 2))}, worker));
    if (failures.length > 0) {
        throw new BuildError('The UD3 firmware source did not compile.\n' + failures.slice(0, 3).join('\n'));
    }
    say('Putting the simulator together…');
    try {
        await runZig(zig, ['cc', ...target, ...objects, ...split(variables.LDFLAGS).filter(noDebug),
            '-o', program]);
    } catch (e) {
        const lines = String(e instanceof Error ? e.message : e).split(/\r?\n/).filter((line) => line.trim());
        throw new BuildError('The simulator could not be put together (linking failed).\n' +
            lines.slice(0, 6).join('\n'));
    }
}

// ---- Getting or building one ----

async function make(choice: SimChoice, say: Say): Promise<void> {
    if (choice.kind === 'folder') {
        const problem = sourceProblem(choice.folder);
        if (problem) {
            throw new BuildError(problem);
        }
    }
    const work = path.join(choiceFolder(choice), 'work');
    const root = path.join(work, 'src');
    await fs.promises.rm(work, {force: true, recursive: true});
    await fs.promises.mkdir(root, {recursive: true});
    try {
        let version: SourceVersion;
        let downloaded = false;
        const program = path.join(work, 'ud3sim');
        let sourceHash: string | undefined;
        if (choice.kind === 'release') {
            say(`Looking up UD3 release ${choice.version}…`);
            const release = await findRelease(choice.version);
            const arch = await simulatorArch();
            const ready = arch && await downloadSimulator(release, firmwareRepo(),
                `${arch}-${process.platform === 'darwin' ? 'macos' : 'linux'}`, say);
            if (ready) {
                await fs.promises.writeFile(program, ready.program);
                version = releaseVersion(release, ready.commit);
                downloaded = true;
            } else {
                version = await fetchReleaseSource(release, root, say);
            }
        } else {
            say('Copying the source…');
            version = await folderVersion(choice.folder);
            // Before copying: a file saved meanwhile rather counts as changed than goes unnoticed
            sourceHash = await hashFolderSource(choice.folder);
            await copyFolderSource(choice.folder, root);
        }
        if (!downloaded) {
            await writeVersionHeaders(root, version);
            await compile(root, work, program, say);
        }
        try {
            if (process.platform !== 'win32') {
                await fs.promises.chmod(program, 0o755);
            }
            // (a simulator that is running keeps the old file)
            await fs.promises.rename(program, choiceProgram(choice));
        } catch (e) {
            console.error('Replacing the simulator', e);
            throw new BuildError('The new simulator could not replace the old one: close the simulated coils, then ' +
                'try again.');
        }
        const info: SimBuildInfo = {
            builtAt: new Date().toISOString(),
            description: version.description,
            downloaded: downloaded || undefined,
            folder: choice.kind === 'folder' ? path.resolve(choice.folder) : undefined,
            kind: choice.kind,
            sourceHash,
            version: version.version,
        };
        await fs.promises.writeFile(infoFile(choiceFolder(choice)), JSON.stringify(info, null, 2));
        if (choice.kind === 'folder') {
            setSimSourceFolder(info.folder);
        }
    } finally {
        await fs.promises.rm(work, {force: true, recursive: true}).catch(() => undefined);
    }
}

function messageOf(e: unknown): string {
    if (e instanceof BuildError || e instanceof UpdateRequestError) {
        return e.message;
    }
    console.error('Simulator build', e);
    return 'Something unexpected went wrong (' + (e instanceof Error ? e.message : String(e)) + ').';
}

/**
 * Gets or builds (again) this simulator. A second call for the same one waits for the running build, different ones are
 * made one after the other. Rejects with a message for the user
 */
export function makeSimulator(choice: SimChoice): Promise<void> {
    const key = simChoiceKey(choice);
    const running = jobs.get(key);
    if (running) {
        return running;
    }
    const say = (text: string) => {
        state.jobs[key] = {building: text};
        progressListeners.get(key)?.forEach((listener) => listener(text));
        sendState();
    };
    say(jobs.size > 0 ? 'Waiting for another simulator…' : 'Starting…');
    const job = lastJob.then(() => make(choice, say)).then(
        () => {
            jobs.delete(key);
            delete state.jobs[key];
            refresh(choice);
        },
        (e) => {
            const message = messageOf(e);
            jobs.delete(key);
            state.jobs[key] = {error: message};
            refresh(choice);
            throw new Error('Simulator: ' + message);
        },
    );
    jobs.set(key, job);
    lastJob = job.catch(() => undefined);
    return job;
}

function refresh(choice: SimChoice) {
    if (choice.kind === 'folder') {
        lookAtFolder(choice.folder);
        state.folders[choice.folder].changed = false;
        checkSourceChanged(choice.folder).catch((e) => console.warn('Comparing the simulator\'s source', e));
    }
    updateReleases();
    sendState();
}

// ---- For connecting coils ----

/** The simulator a coil's options choose (not for a program of the user's own). Rejects if there is none to choose */
export async function resolveSimulator(options: SimConnectionOptions): Promise<SimChoice> {
    adoptOldSimulator();
    if (options.simSource === 'folder') {
        return {folder: options.sourceFolder.trim(), kind: 'folder'};
    } else if (options.release) {
        return {kind: 'release', version: options.release};
    }
    await ensureList();
    updateReleases();
    if (state.releases.length === 0) {
        throw new Error(describeReleaseList(state));
    }
    return {kind: 'release', version: state.releases[0].version};
}

/** Before coils are opened: rejects if one has a simulator that can't be used, instead of failing in a build */
export async function checkSimulators(options: SimConnectionOptions[]) {
    for (const option of options) {
        const choice = option.ownProgram ? undefined : await resolveSimulator(option);
        if (choice?.kind === 'folder') {
            lookAtFolder(choice.folder);
        }
        const problem = getSimProblem(option, state, process.platform === 'win32');
        if (problem) {
            throw new Error(problem);
        }
    }
}

/**
 * For a connecting simulated coil: gets or builds the simulator if it isn't there yet, telling onProgress what is being
 * done. true if it had to be made
 */
export async function ensureSimulatorProgram(choice: SimChoice, onProgress: Say): Promise<boolean> {
    const key = simChoiceKey(choice);
    if (!jobs.has(key) && readInfo(choice)) {
        return false;
    }
    const listeners = progressListeners.get(key) ?? new Set<Say>();
    progressListeners.set(key, listeners.add(onProgress));
    try {
        const job = makeSimulator(choice);
        onProgress(state.jobs[key]?.building || 'Starting…');
        await job;
    } finally {
        listeners.delete(onProgress);
    }
    return true;
}

// ---- For the connect screen ----

function lookAtFolder(folder: string) {
    const found: SimFolderState = {info: readInfo({folder, kind: 'folder'}), problem: sourceProblem(folder)};
    // Known only for this build (checkSourceChanged)
    const before = state.folders[folder];
    found.changed = !found.problem && before?.info?.builtAt === found.info?.builtAt && before?.changed;
    state.folders[folder] = found;
}

/** The connect screen shows a simulated coil (asks every few seconds). folder: the source folder it has, or '' */
export function requestSimState(folder: string) {
    adoptOldSimulator();
    state.defaultFolder = findSourceFolder(getSimSourceFolder());
    folder = folder.trim();
    if (folder) {
        lookAtFolder(folder);
        checkSourceChanged(folder).catch((e) => console.warn('Comparing the simulator\'s source', e));
    }
    updateReleases();
    sendState();
    ensureList();
}

const comparing = new Set<string>();

/** Did the folder's source change since the simulator was built from it? */
async function checkSourceChanged(folder: string) {
    const {info, problem} = state.folders[folder];
    if (comparing.has(folder) || !info?.sourceHash || problem) {
        return;
    }
    comparing.add(folder);
    try {
        const changed = await hashFolderSource(folder) !== info.sourceHash;
        const now = state.folders[folder];
        // Not if it was built again meanwhile
        if (now.info?.builtAt === info.builtAt && changed !== !!now.changed) {
            now.changed = changed;
            sendState();
        }
    } finally {
        comparing.delete(folder);
    }
}
