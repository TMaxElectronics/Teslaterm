import {execFile, spawn} from "child_process";
import {createHash} from "crypto";
import {app} from "electron";
import fs from "fs";
import JSZip from "jszip";
import os from "os";
import path from "path";
import {SimBuildInfo, SimBuildState} from "../../../common/SimProgram";
import {cleanVersion, FIRMWARE_REPO, isNewer, parseRepo, ReleaseInfo, RepoName, repoText} from "../../../common/UpdateTypes";
import {userDataFolder} from "../../DataFolder";
import {ipcs} from "../../ipc/IPCProvider";
import {getSimSourceFolder, getUpdateMemory, setSimSourceFolder, setUpdateMemory} from "../../UIConfigHandler";
import {
    downloadSourceZip,
    fetchLatestRelease,
    fetchRepoTree,
    parseGitHubRepoURL,
    UpdateRequestError,
} from "../../updates/GitHub";
import {downloadSimulator, simulatorArch} from "./SimDownload";
import {findZig, zigArch, zigEnvironment} from "./ZigCompiler";

/*
 * Teslaterm's own UD3 simulator ("Simulated Coil" with the simulator "Built by Teslaterm"): the UD3 firmware built
 * as a program for the PC, so nobody has to build and choose it by hand. Two sources:
 *
 * - "release": the newest release of the UD3 firmware on GitHub (the repository the firmware update check uses; https
 *   only). If the release has a ready simulator for this kind of computer, that is downloaded, checked and used
 *   (SimDownload.ts). Otherwise it is built from the release's source code (the release's own files plus the three
 *   small repositories it includes, each at exactly the version the release names).
 * - "folder": a UD3 source folder on this PC: the one the user chose, or a UD3 clone next to (or in) the Teslaterm
 *   folder when Teslaterm runs from its source folder. The folder is only read.
 *
 * Building happens in Teslaterm's user data folder (simulator/build): the source is copied or unpacked there and
 * compiled with Zig (ZigCompiler.ts; downloaded once, nothing has to be installed). No make and no shell: the list
 * of files and the compiler options are read from the simulator's Makefile. The simulator is a POSIX program, so
 * on Windows a Linux program is built, which Simulator.ts starts in WSL (WSL itself has to be installed there; it
 * needs no compiler or other tools inside). build-info.json next to the program says what it was built from; a
 * failed build leaves the simulator that was there untouched. For a folder it also has a fingerprint of the source
 * files: when they change, the coil's settings offer to build again (it never happens by itself).
 */

const MAX_SOURCE_ZIP_BYTES = 200 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_UNPACKED_FILES = 6000;
const MAX_SUBMODULES = 12;
// The simulator options this Teslaterm starts it with came with this file
const NEEDED_FILE = 'simulator/sim_config.h';

type SourceKind = 'release' | 'folder';

function buildFolder() {
    return userDataFolder('simulator', 'build');
}

/** The program Teslaterm builds, as a path for Simulator.ts (on Windows a Linux program that runs in WSL) */
export function autoSimProgram() {
    return path.join(buildFolder(), 'ud3sim');
}

function infoFile() {
    return path.join(buildFolder(), 'build-info.json');
}

function firmwareRepo(): RepoName {
    return parseRepo(getUpdateMemory().firmwareRepo, FIRMWARE_REPO);
}

let state: SimBuildState = {built: undefined, source: ''};
let running: Promise<void> | undefined;
let checked = false;

// Told what a running build is doing (coils that wait for it)
const progressListeners = new Set<(text: string) => void>();

function setState(patch: Partial<SimBuildState>) {
    state = {...state, ...patch, latestRelease: cleanVersion(getUpdateMemory().firmwareLatest?.version)};
    if (patch.building) {
        progressListeners.forEach((listener) => listener(patch.building));
    }
    ipcs?.connectionUI?.sendSimBuildState(state);
}

/** A build problem with a text for the user */
class BuildError extends Error {
}

// ---- The source folder on this PC ----

function isUD3Source(folder: string) {
    return fs.existsSync(path.join(folder, 'simulator', 'Makefile'));
}

/** The UD3 firmware source folder to build from: the chosen one, else a UD3 clone next to (or in) the source folder */
function findSource(): {source: string, sourceProblem?: string} {
    const candidates = [getSimSourceFolder()];
    if (!app.isPackaged) {
        const appFolder = app.getAppPath();
        candidates.push(path.join(appFolder, '..', 'UD3'), path.join(appFolder, 'UD3'));
    }
    const source = candidates.filter((f) => f).find(isUD3Source);
    if (!source) {
        return {source: ''};
    }
    if (!fs.existsSync(path.join(source, ...NEEDED_FILE.split('/')))) {
        return {
            source: path.resolve(source),
            sourceProblem: 'This UD3 firmware source is too old for Teslaterm\'s simulator (no sim_config.h): ' +
                'update it or choose a newer one.',
        };
    }
    return {source: path.resolve(source)};
}

function git(folder: string, args: string[]): Promise<string | undefined> {
    return new Promise((resolve) => {
        execFile('git', ['-C', folder, ...args], {timeout: 15_000, windowsHide: true}, (error, stdout) =>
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

async function findRelease(): Promise<ReleaseInfo> {
    if (getUpdateMemory().enabled === false) {
        throw new BuildError('Online checks are off: switch them on ("Updates and versions" in the top bar menu) ' +
            'or build the simulator from a folder.');
    }
    const repo = firmwareRepo();
    setState({building: 'Looking up the newest UD3 firmware release…'});
    const release = await fetchLatestRelease(repo);
    if (!release) {
        throw new BuildError(`${repoText(repo)} has no release yet.`);
    }
    setUpdateMemory({firmwareLatest: release});
    return release;
}

async function fetchReleaseSource(release: ReleaseInfo, target: string): Promise<SourceVersion> {
    const repo = firmwareRepo();
    const tree = await fetchRepoTree(repo, release.tag);
    if (!tree.paths.has('simulator/Makefile') || !tree.paths.has(NEEDED_FILE)) {
        throw new BuildError(`UD3 release ${release.version} has no simulator for Teslaterm yet; use "Build from a ` +
            'folder…".');
    }
    setState({building: `Downloading the source of release ${release.version}…`});
    const budget = {bytes: MAX_UNPACKED_BYTES, files: MAX_UNPACKED_FILES};
    const data = await downloadSourceZip(repo, `refs/tags/${release.tag}`, MAX_SOURCE_ZIP_BYTES);
    setState({building: 'Unpacking the source…'});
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
        setState({building: `Downloading ${repoText(moduleRepo)} (part of the firmware)…`});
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

async function compile(root: string, work: string, program: string): Promise<void> {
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
    const zig = await findZig((text) => setState({building: text}));
    const objectFolder = path.join(work, 'obj');
    await fs.promises.mkdir(objectFolder, {recursive: true});
    const objects = sources.map((file, i) => path.join(objectFolder, `${i}_${path.basename(file, '.c')}.o`));
    let next = 0;
    let done = 0;
    const failures: string[] = [];
    setState({building: `Compiling… (0 of ${sources.length} files)`});
    const worker = async () => {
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
                setState({building: `Compiling… (${done} of ${sources.length} files)`});
            }
        }
    };
    await Promise.all(Array.from({length: Math.max(1, Math.min(8, os.cpus().length))}, worker));
    if (failures.length > 0) {
        throw new BuildError('The UD3 firmware source did not compile.\n' + failures.slice(0, 3).join('\n'));
    }
    setState({building: 'Putting the simulator together…'});
    try {
        await runZig(zig, ['cc', ...target, ...objects, ...split(variables.LDFLAGS).filter(noDebug),
            '-o', program]);
    } catch (e) {
        const lines = String(e instanceof Error ? e.message : e).split(/\r?\n/).filter((line) => line.trim());
        throw new BuildError('The simulator could not be put together (linking failed).\n' +
            lines.slice(0, 6).join('\n'));
    }
}

// ---- Building ----

function readInfo(): SimBuildInfo | undefined {
    try {
        const info = JSON.parse(fs.readFileSync(infoFile(), 'utf8'));
        return (info?.kind === 'release' || info?.kind === 'folder') && typeof info.version === 'string' &&
            fs.existsSync(autoSimProgram()) ? info : undefined;
    } catch (e) {
        return undefined;
    }
}

function refresh(patch: Partial<SimBuildState> = {}) {
    const found = findSource();
    const info = readInfo();
    // Known only for this build and this folder (checkSourceChanged)
    const sourceChanged = state.sourceChanged && info?.builtAt === state.info?.builtAt && info?.folder === found.source;
    setState({...found, built: !!info, info, sourceChanged, sourceProblem: found.sourceProblem, ...patch});
}

async function build(kind: SourceKind): Promise<void> {
    const found = findSource();
    setState({...found, building: 'Starting…', error: undefined, sourceProblem: found.sourceProblem});
    if (kind === 'folder' && (!found.source || found.sourceProblem)) {
        throw new BuildError(found.sourceProblem || 'Choose the UD3 firmware source folder first.');
    }
    const work = path.join(buildFolder(), 'work');
    const root = path.join(work, 'src');
    await fs.promises.rm(work, {force: true, recursive: true});
    await fs.promises.mkdir(root, {recursive: true});
    try {
        let version: SourceVersion;
        let downloaded = false;
        const program = path.join(work, 'ud3sim');
        let sourceHash: string | undefined;
        if (kind === 'release') {
            const release = await findRelease();
            const arch = await simulatorArch();
            const ready = arch && await downloadSimulator(release, firmwareRepo(),
                `${arch}-${process.platform === 'darwin' ? 'macos' : 'linux'}`, (text) => setState({building: text}));
            if (ready) {
                await fs.promises.writeFile(program, ready.program);
                version = releaseVersion(release, ready.commit);
                downloaded = true;
            } else {
                version = await fetchReleaseSource(release, root);
            }
        } else {
            setState({building: 'Copying the firmware source…'});
            version = await folderVersion(found.source);
            // Before copying: a file saved meanwhile rather counts as changed than goes unnoticed
            sourceHash = await hashFolderSource(found.source);
            await copyFolderSource(found.source, root);
        }
        if (!downloaded) {
            await writeVersionHeaders(root, version);
            await compile(root, work, program);
        }
        try {
            await fs.promises.copyFile(program, autoSimProgram());
            if (process.platform !== 'win32') {
                await fs.promises.chmod(autoSimProgram(), 0o755);
            }
        } catch (e) {
            throw new BuildError('The new simulator could not replace the old one, which is probably running: ' +
                'close the simulated coils, then try again.');
        }
        const info: SimBuildInfo = {
            builtAt: new Date().toISOString(),
            description: version.description,
            downloaded: downloaded || undefined,
            folder: kind === 'folder' ? found.source : undefined,
            kind,
            sourceHash,
            version: version.version,
        };
        await fs.promises.writeFile(infoFile(), JSON.stringify(info, null, 2));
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
 * Gets (or updates) Teslaterm's own simulator from the newest release or builds it from the source folder; one at a
 * time (a second call waits for the running one). Rejects with a message for the user
 */
export function buildSimulator(kind: SourceKind): Promise<void> {
    running ??= build(kind).then(
        () => {
            running = undefined;
            refresh({building: undefined, builtAt: new Date().toISOString(), error: undefined});
        },
        (e) => {
            running = undefined;
            const message = messageOf(e);
            refresh({
                building: undefined,
                // A source folder that can't be used is said by the state already
                error: message === state.sourceProblem ? undefined : message,
            });
            throw new Error('Simulator: ' + message);
        },
    );
    return running;
}

/**
 * For a connecting simulated coil: builds the simulator if it isn't built yet (from the source folder if there is
 * one, else from the newest release), telling onProgress what the build is doing. true if it had to be built
 */
export async function ensureAutoSimulator(onProgress: (text: string) => void): Promise<boolean> {
    if (!running) {
        refresh();
        checked = true;
        if (state.built) {
            return false;
        }
    }
    progressListeners.add(onProgress);
    try {
        onProgress(state.building || 'Starting…');
        await buildSimulator(state.source && !state.sourceProblem ? 'folder' : 'release');
    } finally {
        progressListeners.delete(onProgress);
    }
    return true;
}

/** For the connect screen (asks every few seconds) */
export function requestSimBuildState() {
    if (running) {
        ipcs?.connectionUI?.sendSimBuildState(state);
    } else {
        checked = true;
        refresh();
        checkSourceChanged().catch((e) => console.warn('Comparing the simulator\'s source', e));
    }
}

let comparing = false;

/** Did the folder's source change since the simulator was built from it? */
async function checkSourceChanged() {
    const info = state.info;
    const source = state.source;
    if (comparing || info?.kind !== 'folder' || !info.sourceHash || info.folder !== source || state.sourceProblem) {
        return;
    }
    comparing = true;
    try {
        const changed = await hashFolderSource(source) !== info.sourceHash;
        // Not if a build started (or another folder was chosen) meanwhile
        if (!running && state.info?.builtAt === info.builtAt && state.source === source &&
            changed !== !!state.sourceChanged) {
            setState({sourceChanged: changed});
        }
    } finally {
        comparing = false;
    }
}

/** A source folder chosen by the user: remembered, and the simulator is built from it right away */
export function chooseSimSource(folder: string) {
    if (!isUD3Source(folder)) {
        // The folder in use stays
        setState({error: `${folder} has no "simulator" folder with a Makefile: choose the top folder of the UD3 ` +
            'source.'});
        return;
    }
    setSimSourceFolder(folder);
    refresh({error: undefined});
    if (!state.sourceProblem) {
        buildSimulator('folder').catch(() => undefined);
    }
}

/**
 * For the update notices: the simulator was built from a release and a newer release exists. undefined while a
 * build runs and for a simulator built from a folder (that one is the user's own to rebuild).
 */
export function getSimUpdate(): {built: string, latest: string} | undefined {
    if (!checked) {
        checked = true;
        refresh();
    }
    const latest = cleanVersion(getUpdateMemory().firmwareLatest?.version);
    const info = state.info;
    if (running || !info || info.kind !== 'release' || !latest || !isNewer(latest, info.version)) {
        return undefined;
    }
    return {built: info.version, latest};
}
