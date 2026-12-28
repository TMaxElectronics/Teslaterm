import {execFile, spawn} from "child_process";
import {createHash} from "crypto";
import {app} from "electron";
import fs from "fs";
import * as https from "https";
import os from "os";
import path from "path";
import {userDataFolder} from "../../DataFolder";

/*
 * The C compiler Teslaterm builds the UD3 simulator with: Zig ("zig cc"), one self-contained download that needs
 * nothing installed and can also build Linux programs on Windows. The same compiler and version the PC preview
 * engine is built with (ud3synth/build.js).
 *
 * Used, in this order: $ZIG, the one Teslaterm downloaded before (user data folder, tools/), the one of the preview
 * engine's build when Teslaterm runs from its source folder (ud3synth/.zig), a zig on the PATH. Otherwise Zig
 * 0.13.0 is downloaded once from ziglang.org (45 to 80 MB, https only) and checked against the SHA-256 written
 * down here before it is unpacked.
 */

const ZIG_VERSION = '0.13.0';
const DOWNLOAD_HOST = 'ziglang.org';

// From https://ziglang.org/download/index.json (version 0.13.0)
const DOWNLOADS: {[platform: string]: {file: string, sha256: string}} = {
    'aarch64-linux': {
        file: 'zig-linux-aarch64-0.13.0.tar.xz',
        sha256: '041ac42323837eb5624068acd8b00cd5777dac4cf91179e8dad7a7e90dd0c556',
    },
    'aarch64-macos': {
        file: 'zig-macos-aarch64-0.13.0.tar.xz',
        sha256: '46fae219656545dfaf4dce12fb4e8685cec5b51d721beee9389ab4194d43394c',
    },
    'aarch64-windows': {
        file: 'zig-windows-aarch64-0.13.0.zip',
        sha256: '95ff88427af7ba2b4f312f45d2377ce7a033e5e3c620c8caaa396a9aba20efda',
    },
    'x86_64-linux': {
        file: 'zig-linux-x86_64-0.13.0.tar.xz',
        sha256: 'd45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea',
    },
    'x86_64-macos': {
        file: 'zig-macos-x86_64-0.13.0.tar.xz',
        sha256: '8b06ed1091b2269b700b3b07f8e3be3b833000841bae5aa6a09b1a8b4773effd',
    },
    'x86_64-windows': {
        file: 'zig-windows-x86_64-0.13.0.zip',
        sha256: 'd859994725ef9402381e557c60bb57497215682e355204d754ee3df75ee3c158',
    },
};

export function zigArch(): string | undefined {
    return ({arm64: 'aarch64', x64: 'x86_64'} as {[arch: string]: string})[os.arch()];
}

function zigPlatform(): string {
    const system = ({darwin: 'macos', linux: 'linux', win32: 'windows'} as {[p: string]: string})[process.platform];
    const arch = zigArch();
    if (!arch || !system || !DOWNLOADS[`${arch}-${system}`]) {
        throw new Error(`There is no compiler download for this kind of computer (${process.platform}, ${os.arch()}).`);
    }
    return `${arch}-${system}`;
}

function toolsFolder() {
    return userDataFolder('tools');
}

/** Where Zig keeps what it compiled before (its own cache), inside Teslaterm's folder */
export function zigEnvironment(): NodeJS.ProcessEnv {
    const cache = path.join(toolsFolder(), 'zig-cache');
    return {...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: cache};
}

/**
 * Does this compiler start? On Windows its first start takes over half a second (the virus scanner reads the program),
 * and Node.js waits for that even in execFile: no coil was served meanwhile, which was reported as an internal error. So
 * the command prompt starts it there; later starts are fast.
 */
function works(zig: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        try {
            const done = (error: Error | null) => resolve(!error);
            // (only a full path: the command prompt looks for "zig" in other places, and it replaces %name%)
            if (process.platform === 'win32' && path.isAbsolute(zig) && !/["%]/.test(zig)) {
                execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${zig}" version"`],
                    {timeout: 20_000, windowsHide: true, windowsVerbatimArguments: true}, done);
                return;
            }
            execFile(zig, ['version'], {timeout: 20_000, windowsHide: true}, done);
        } catch (e) {
            resolve(false);
        }
    });
}

function download(url: URL, file: string, onProgress: (percent: number) => void): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        if (url.protocol !== 'https:' || url.hostname !== DOWNLOAD_HOST) {
            reject(new Error(`The compiler is only downloaded from ${DOWNLOAD_HOST}.`));
            return;
        }
        const request = https.get(url, {headers: {'User-Agent': 'Teslaterm-build'}, timeout: 30_000}, (response) => {
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`${DOWNLOAD_HOST} answered with an error (${response.statusCode}).`));
                return;
            }
            const total = Number(response.headers['content-length']) || 0;
            const hash = createHash('sha256');
            const out = fs.createWriteStream(file);
            let received = 0;
            let lastPercent = -1;
            response.on('data', (chunk: Buffer) => {
                hash.update(chunk);
                received += chunk.length;
                const percent = total > 0 ? Math.floor(100 * received / total) : 0;
                if (percent !== lastPercent) {
                    lastPercent = percent;
                    onProgress(percent);
                }
            });
            response.pipe(out);
            out.on('error', reject);
            response.on('error', () => reject(new Error('The download was cut off: try again.')));
            out.on('finish', () => {
                if (!response.complete || (total > 0 && received !== total)) {
                    reject(new Error('The download was cut off: try again.'));
                } else {
                    resolve(hash.digest('hex'));
                }
            });
        });
        request.on('timeout', () => request.destroy(new Error(`${DOWNLOAD_HOST} did not answer in time.`)));
        request.on('error', (e: NodeJS.ErrnoException) => reject(new Error(
            `The compiler could not be downloaded from ${DOWNLOAD_HOST} (${e.code || e.message}): check the ` +
            'internet connection.')));
    });
}

function unpack(archive: string, folder: string): Promise<void> {
    // tar is part of Windows 10 and newer (bsdtar, reads .zip too; by its full path: other tars on the PATH can't),
    // of Linux and of macOS
    const tar = process.platform === 'win32' ?
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    return new Promise<void>((resolve, reject) => {
        const child = spawn(tar, ['-xf', archive, '-C', folder], {windowsHide: true});
        let errors = '';
        child.stderr.on('data', (d) => errors += d);
        child.on('error', (e) => reject(new Error(`Unpacking the compiler needs the program "tar": ${e.message}`)));
        child.on('close', (code) => code === 0 ? resolve() :
            reject(new Error(`Unpacking the compiler failed (tar, exit code ${code}). ${errors.trim().slice(-300)}`)));
    });
}

let pending: Promise<string> | undefined;

/** A zig program that runs, downloaded if this computer has none yet. progress: what the download is doing */
export function findZig(progress: (text: string) => void): Promise<string> {
    pending ??= locate(progress).finally(() => pending = undefined);
    return pending;
}

async function locate(progress: (text: string) => void): Promise<string> {
    const platform = zigPlatform();
    const [arch, system] = platform.split('-');
    const folderName = `zig-${system}-${arch}-${ZIG_VERSION}`;
    const exe = process.platform === 'win32' ? 'zig.exe' : 'zig';
    const own = path.join(toolsFolder(), folderName, exe);
    const candidates = [process.env.ZIG, own];
    if (!app.isPackaged) {
        candidates.push(path.join(app.getAppPath(), 'ud3synth', '.zig', folderName, exe));
    }
    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate) && await works(candidate)) {
            return candidate;
        }
    }
    if (await works('zig')) {
        return 'zig';
    }
    const entry = DOWNLOADS[platform];
    const tools = toolsFolder();
    await fs.promises.mkdir(tools, {recursive: true});
    const archive = path.join(tools, entry.file + '.download');
    const staging = path.join(tools, folderName + '.unpacking');
    try {
        progress('Downloading the compiler (once)…');
        const url = new URL(`https://${DOWNLOAD_HOST}/download/${ZIG_VERSION}/${entry.file}`);
        const actual = await download(url, archive, (percent) =>
            progress(`Downloading the compiler (once)… ${percent} %`));
        if (actual !== entry.sha256) {
            throw new Error('The downloaded compiler doesn\'t match its checksum, so it was not used.');
        }
        progress('Unpacking the compiler…');
        await fs.promises.rm(staging, {force: true, recursive: true});
        await fs.promises.mkdir(staging);
        await unpack(archive, staging);
        await fs.promises.rm(path.join(tools, folderName), {force: true, recursive: true});
        await fs.promises.rename(path.join(staging, folderName), path.join(tools, folderName));
    } finally {
        await fs.promises.rm(archive, {force: true}).catch(() => undefined);
        await fs.promises.rm(staging, {force: true, recursive: true}).catch(() => undefined);
    }
    if (!await works(own)) {
        throw new Error('The downloaded compiler does not start on this computer.');
    }
    return own;
}
