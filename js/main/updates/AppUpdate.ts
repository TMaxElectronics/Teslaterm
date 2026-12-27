import {spawn} from "child_process";
import {createHash} from "crypto";
import {app} from "electron";
import * as fs from "fs";
import * as path from "path";
import {PlayerActivity} from "../../common/MediaTypes";
import {APP_CHECKSUMS, APP_REPO, AppInstallState, isNewer, ReleaseInfo, repoText} from "../../common/UpdateTypes";
import {beginUtilitySession, endUtilitySession} from "../connection/connection";
import {userDataFolder} from "../DataFolder";
import {quitWithoutAsking} from "../main_electron";
import {media_state} from "../media/media_player";
import {confirmQuitWithSongSettings} from "../midi/MidiSettingsPrompt";
import {isShowMode} from "../ShowMode";
import {getUpdateMemory, saveUIConfigNow, setUpdateMemory} from "../UIConfigHandler";
import {confirmQuitWithVMS} from "../vms/SessionVMS";
import {downloadReleaseAsset, fetchLatestRelease, UpdateRequestError, usesTestServer} from "./GitHub";

/*
 * Teslaterm updates itself with one click ("Update now" in the notice about a newer release): it downloads the
 * installer for this system from that release, compares it with the release's SHA256SUMS.txt, installs it and starts
 * the new version.
 *
 * - Windows, installed with the setup program: the new setup program is started (for this user only, never with
 *   administrator rights). It waits for Teslaterm to end, replaces it and starts it again.
 * - Linux AppImage: the file is replaced and started again.
 * - Everything else keeps the way to the release's page: a run from the source folder, the unpacked zip builds, a .deb
 *   (needs root), macOS (only signed programs can update themselves there).
 *
 * Only ever from Teslaterm's own repository on github.com (APP_REPO; with another "appRepo" in tt-ui-config.json the
 * page is opened) and over https (GitHub.ts). Nothing is started unless its checksum matches, and it is compared once
 * more with the file on disk right before that. The checksums come from the same release: they protect against damaged
 * and mixed up files, not against somebody who can publish releases there.
 *
 * Interlock, the one of the firmware updater: beginUtilitySession() refuses while coils are open or being opened (armed
 * or not) or a firmware update runs, and no coil can be connected until the update is over. From the main screen the
 * notice first closes the session the way it does for a firmware update.
 *
 * electron-updater is not used: it checks against a file of its own (latest.yml) instead of SHA256SUMS.txt, has its
 * own idea of repository and versions next to UpdateCheck.ts, and what it would do here is the few lines below.
 *
 * For tests: a build with "teslatermTestBuild": true in its package.json (-c.extraMetadata.teslatermTestBuild=true) may
 * update from the test server of TT_UPDATE_API_BASE. All other builds open the release's page while that is set.
 */

const MAX_INSTALLER_BYTES = 500 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 64 * 1024;
// The folder of earlier downloads is deleted this long after the start (a setup program may still be ending)
const CLEANUP_MS = 60_000;

let state: AppInstallState = {phase: 'idle'};
let changed: () => void = () => {};
let abort: AbortController | undefined;

export function getAppInstallState() {
    return state;
}

function setState(next: AppInstallState) {
    state = next;
    changed();
}

function isTestBuild(): boolean {
    try {
        return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'))
            .teslatermTestBuild === true;
    } catch (e) {
        return false;
    }
}

/** The AppImage Teslaterm runs from, if it can be replaced */
function ownAppImage(): string | undefined {
    try {
        const file = fs.realpathSync(process.env.APPIMAGE);
        fs.accessSync(path.dirname(file), fs.constants.W_OK);
        return file;
    } catch (e) {
        return undefined;
    }
}

function findInstallerName(): string | undefined {
    if (!app.isPackaged || (usesTestServer() && !isTestBuild())) {
        return undefined;
    }
    if (process.platform === 'win32') {
        // The setup program puts the uninstaller next to Teslaterm; the unpacked zip has none
        const program = path.basename(process.execPath, '.exe');
        return fs.existsSync(path.join(path.dirname(process.execPath), `Uninstall ${program}.exe`)) ?
            'teslaterm-setup-windows.exe' : undefined;
    }
    if (process.platform === 'linux' && process.env.APPIMAGE && ownAppImage()) {
        return process.arch === 'x64' ? 'teslaterm-linux-x86_64.AppImage' :
            process.arch === 'arm64' ? 'teslaterm-linux-arm64.AppImage' : undefined;
    }
    return undefined;
}

// '': none. undefined: not looked yet
let installerName: string | undefined;

/** The file of a release that updates this installation (named by package.json and release.yml), if one can */
function getInstallerName(): string | undefined {
    installerName ??= findInstallerName() ?? '';
    return installerName || undefined;
}

/** Can this installation update itself to this release? */
export function canInstallApp(release: ReleaseInfo | undefined): boolean {
    const name = getInstallerName();
    const own = (getUpdateMemory().appRepo || repoText(APP_REPO)).trim().toLowerCase() ===
        repoText(APP_REPO).toLowerCase();
    return !!release && !!name && own &&
        [name, APP_CHECKSUMS].every((file) => release.assets.some((asset) => asset.name === file));
}

/** The SHA-256 of a file in sha256sum's list; undefined unless it is there exactly once */
function findChecksum(list: string, name: string): string | undefined {
    const found = list.split(/\r?\n/).map((line) => /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim()))
        .filter((match) => match?.[2] === name);
    return found.length === 1 ? found[0][1].toLowerCase() : undefined;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function download(): Promise<{name: string, checksum: string, data: Buffer}> {
    abort = new AbortController();
    const signal = abort.signal;
    // A fresh look: the files have to belong to what GitHub lists right now
    const release = await fetchLatestRelease(APP_REPO);
    if (!release || !isNewer(release.version, app.getVersion()) || !canInstallApp(release)) {
        throw new UpdateRequestError('The newest release has no update for this installation.');
    }
    setUpdateMemory({appLatest: release});
    const name = getInstallerName();
    const find = (file: string) => release.assets.find((asset) => asset.name === file);
    const list = await downloadReleaseAsset(find(APP_CHECKSUMS), APP_REPO, MAX_CHECKSUMS_BYTES, {signal});
    const checksum = findChecksum(list.toString('utf8'), name);
    if (!checksum) {
        throw new UpdateRequestError('The release has no checksum for the update, so it was not installed.');
    }
    const asset = find(name);
    const text = `Downloading Teslaterm ${release.version}…`;
    const data = await downloadReleaseAsset(asset, APP_REPO, MAX_INSTALLER_BYTES, {
        onProgress: (received) => {
            const percent = asset.sizeBytes > 0 ?
                Math.min(100, Math.floor(received * 100 / asset.sizeBytes)) : undefined;
            if (!signal.aborted && percent !== state.percent) {
                setState({canCancel: true, percent, phase: 'busy', text});
            }
        },
        signal,
    });
    if (sha256(data) !== checksum) {
        throw new UpdateRequestError('The download does not match the release\'s checksum, so it was not installed.');
    }
    return {checksum, data, name};
}

/** Compares the file once more, so that what is started is what was checked */
async function checkFile(file: string, checksum: string) {
    if (sha256(await fs.promises.readFile(file)) !== checksum) {
        throw new UpdateRequestError('The downloaded file was changed on this PC, so it was not installed.');
    }
}

async function runWindowsSetup(file: string, checksum: string) {
    await checkFile(file, checksum);
    await new Promise<void>((resolve, reject) => {
        // Options of electron-builder's setup program: it is an update (waits for Teslaterm to end, keeps the
        // shortcuts), and Teslaterm is started afterwards. It shows its small progress window
        const child = spawn(file, ['--updated', '--force-run'], {
            cwd: path.dirname(file), detached: true, stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

async function replaceAppImage(downloaded: string, checksum: string) {
    const target = ownAppImage();
    if (!target) {
        throw new UpdateRequestError('The AppImage can\'t be replaced in its folder.');
    }
    // Next to the old file first: only a rename within one folder replaces it in one step
    const next = target + '.update';
    try {
        await fs.promises.copyFile(downloaded, next);
        await fs.promises.chmod(next, 0o755);
        await checkFile(next, checksum);
        await fs.promises.rename(next, target);
    } catch (e) {
        await fs.promises.rm(next, {force: true}).catch(() => undefined);
        throw e;
    }
    app.relaunch({args: [], execPath: target});
}

function updateFolder() {
    return userDataFolder('app-updates');
}

async function run(): Promise<'quitting' | 'cancelled'> {
    setState({canCancel: true, phase: 'busy', text: 'Looking up the newest release…'});
    const {checksum, data, name} = await download();
    setState({phase: 'busy', text: 'Installing…'});
    await fs.promises.mkdir(updateFolder(), {recursive: true});
    const folder = await fs.promises.mkdtemp(path.join(updateFolder(), 'update-'));
    const file = path.join(folder, name);
    await fs.promises.writeFile(file, data, {flag: 'wx'});
    // The same questions as when the window is closed, except whether to quit
    if (!await confirmQuitWithVMS() || !await confirmQuitWithSongSettings()) {
        return 'cancelled';
    }
    saveUIConfigNow(true);
    if (process.platform === 'win32') {
        await runWindowsSetup(file, checksum);
    } else {
        await replaceAppImage(file, checksum);
    }
    quitWithoutAsking();
    return 'quitting';
}

export async function installAppUpdate() {
    if (state.phase === 'busy') {
        return;
    }
    if (!canInstallApp(getUpdateMemory().appLatest)) {
        setState({phase: 'error', text: 'This installation can\'t update itself.'});
        return;
    }
    if (isShowMode() || media_state.state === PlayerActivity.playing || !beginUtilitySession()) {
        setState({phase: 'error', text: 'Close the session first: no coil may be connected during the update.'});
        return;
    }
    let result: 'quitting' | 'cancelled' | undefined;
    try {
        result = await run();
        if (result === 'cancelled') {
            setState({phase: 'idle'});
        }
    } catch (e) {
        if (e instanceof UpdateRequestError && e.kind === 'cancelled') {
            setState({phase: 'idle'});
        } else {
            console.error('Teslaterm update', e);
            setState({
                phase: 'error',
                text: e instanceof UpdateRequestError ? e.message :
                    `The update could not be installed (${e instanceof Error ? e.message : e}).`,
            });
        }
    } finally {
        abort = undefined;
        if (result !== 'quitting') {
            endUtilitySession();
            deleteDownloads();
        }
    }
}

export function cancelAppUpdate() {
    if (state.canCancel) {
        abort?.abort();
    }
}

/** The notice was closed after a failed try */
export function forgetAppUpdateError() {
    if (state.phase === 'error') {
        state = {phase: 'idle'};
    }
}

function deleteDownloads() {
    fs.promises.rm(updateFolder(), {force: true, recursive: true}).catch((e) =>
        console.warn('Deleting downloaded updates', e));
}

/** onChange: the state has to be sent to the window */
export function initAppUpdate(onChange: () => void) {
    changed = onChange;
    if (getInstallerName()) {
        setTimeout(() => state.phase !== 'busy' && deleteDownloads(), CLEANUP_MS);
    }
}
