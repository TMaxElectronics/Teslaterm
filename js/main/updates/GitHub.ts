import * as http from "http";
import * as https from "https";
import {pickLatestRelease, readReleases, ReleaseAsset, ReleaseInfo, RepoName} from "../../common/UpdateTypes";

/*
 * The only place Teslaterm talks to the internet: GitHub's public release list of a repository, and release files.
 * Requests carry a fixed User-Agent and nothing about the user, the computer or the coils. Only https, only GitHub's
 * hosts, with size and time limits.
 *
 * For tests, TT_UPDATE_API_BASE can point the requests to a server on this computer (http://127.0.0.1:<port> or
 * http://localhost:<port>, nothing else is accepted): release lists come from <base>/repos/..., and release files may
 * then come from that server too. Teslaterm's own update (AppUpdate.ts) doesn't use it, except in a build made for
 * testing.
 */

const API_HOST = 'https://api.github.com';
const USER_AGENT = 'Teslaterm-update-check';
const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 3;
// A UD3 firmware file is about 0.3 MB
export const MAX_FIRMWARE_BYTES = 4 * 1024 * 1024;

// Where a release file may come from: the release's own address, and the storage GitHub redirects it to
const DOWNLOAD_HOSTS = [
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com',
];

export class UpdateRequestError extends Error {
    // For the user ("GitHub didn't answer"), without internals
    constructor(message: string, public readonly kind: 'offline' | 'limited' | 'cancelled' | 'other' = 'other') {
        super(message);
    }
}

function testBase(): URL | undefined {
    const text = process.env.TT_UPDATE_API_BASE;
    if (!text) {
        return undefined;
    }
    try {
        const url = new URL(text);
        const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        return local && url.protocol === 'http:' ? url : undefined;
    } catch (e) {
        return undefined;
    }
}

/** Are requests sent to a test server on this computer? */
export function usesTestServer() {
    return testBase() !== undefined;
}

function isTestURL(url: URL) {
    const base = testBase();
    return !!base && url.protocol === 'http:' && url.host === base.host;
}

interface Response {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

export interface DownloadOptions {
    // Called with every piece that arrives
    onProgress?: (receivedBytes: number) => void;
    // Aborting it ends the download with an error of the kind "cancelled"
    signal?: AbortSignal;
}

function requestOnce(url: URL, accept: string, maxBytes: number, options: DownloadOptions = {}): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
        const cancelled = () => new UpdateRequestError('Cancelled', 'cancelled');
        if (options.signal?.aborted) {
            reject(cancelled());
            return;
        }
        const module = url.protocol === 'http:' ? http : https;
        const request = module.get(url, {
            headers: {'Accept': accept, 'User-Agent': USER_AGENT},
            timeout: TIMEOUT_MS,
        }, (response) => {
            const status = response.statusCode ?? 0;
            const declared = Number(response.headers['content-length']);
            if (status === 200 && Number.isFinite(declared) && declared > maxBytes) {
                request.destroy();
                reject(new UpdateRequestError(`The file is larger than allowed (${declared} bytes, the limit is ` +
                    `${maxBytes})`));
                return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxBytes) {
                    request.destroy();
                    reject(new UpdateRequestError(`The file is larger than allowed (more than ${maxBytes} bytes)`));
                } else {
                    chunks.push(chunk);
                    options.onProgress?.(size);
                }
            });
            response.on('end', () => {
                const body = Buffer.concat(chunks);
                if (status === 200 && Number.isFinite(declared) && body.length !== declared) {
                    reject(new UpdateRequestError('The download was cut off: try again.'));
                } else if (!response.complete) {
                    reject(new UpdateRequestError('The download was cut off: try again.'));
                } else {
                    resolve({body, headers: response.headers, status});
                }
            });
            response.on('error', () => reject(new UpdateRequestError('The download was cut off: try again.')));
        });
        options.signal?.addEventListener('abort', () => {
            // First the reason, then the errors that ending the request causes
            reject(cancelled());
            request.destroy();
        }, {once: true});
        request.on('timeout', () => {
            request.destroy();
            reject(new UpdateRequestError('GitHub did not answer in time', 'offline'));
        });
        request.on('error', (e: NodeJS.ErrnoException) => {
            reject(e instanceof UpdateRequestError ? e :
                new UpdateRequestError(`GitHub can't be reached (${e.code || e.message})`, 'offline'));
        });
    });
}

function statusError(response: Response, what: string): UpdateRequestError {
    const remaining = response.headers['x-ratelimit-remaining'];
    if (response.status === 429 || (response.status === 403 && (remaining === '0' || remaining === undefined))) {
        return new UpdateRequestError('GitHub\'s checks per hour for this internet connection are used up: try ' +
            'again in an hour.', 'limited');
    }
    if (response.status === 404) {
        return new UpdateRequestError(`${what} was not found on GitHub`);
    }
    return new UpdateRequestError(`GitHub answered with an error (${response.status})`);
}

function repoPath(repo: RepoName) {
    return `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
}

/** The last 30 releases (no drafts, no prereleases) of a repository that have a version as tag */
export async function fetchReleases(repo: RepoName): Promise<ReleaseInfo[]> {
    const base = testBase()?.origin ?? API_HOST;
    const url = new URL(`${base}/repos/${repoPath(repo)}/releases?per_page=30`);
    const response = await requestOnce(url, 'application/vnd.github+json', MAX_JSON_BYTES);
    if (response.status !== 200) {
        throw statusError(response, `The repository ${repo.owner}/${repo.repo}`);
    }
    let list: unknown;
    try {
        list = JSON.parse(response.body.toString('utf-8'));
    } catch (e) {
        throw new UpdateRequestError('GitHub\'s answer could not be read');
    }
    return readReleases(list);
}

/** The newest release (no drafts, no prereleases) of a repository; undefined if it has none with a version as tag */
export async function fetchLatestRelease(repo: RepoName): Promise<ReleaseInfo | undefined> {
    return pickLatestRelease(await fetchReleases(repo));
}

/** Is this the address of a file of a release of this repository on github.com? */
export function isReleaseAssetURL(text: string, repo: RepoName): boolean {
    let url: URL;
    try {
        url = new URL(text);
    } catch (e) {
        return false;
    }
    if (isTestURL(url)) {
        return true;
    }
    const prefix = `/${repo.owner}/${repo.repo}/releases/download/`.toLowerCase();
    return url.protocol === 'https:' && url.hostname === 'github.com' && url.username === '' && url.port === '' &&
        url.pathname.toLowerCase().startsWith(prefix);
}

function isDownloadHost(url: URL) {
    return isTestURL(url) ||
        (url.protocol === 'https:' && url.port === '' && url.username === '' && DOWNLOAD_HOSTS.includes(url.hostname));
}

/**
 * Downloads a file of a release. Only from the release's address on github.com, following GitHub's redirect to its
 * own file storage and nowhere else; no more than maxBytes; the size has to be the one the release list states.
 */
export async function downloadReleaseAsset(
    asset: ReleaseAsset, repo: RepoName, maxBytes: number, options: DownloadOptions = {},
): Promise<Buffer> {
    if (!isReleaseAssetURL(asset.url, repo)) {
        throw new UpdateRequestError('The release lists a file address outside github.com, so nothing was ' +
            'downloaded.');
    }
    if (asset.sizeBytes > maxBytes) {
        throw new UpdateRequestError(`${asset.name} is larger than such a file can be (${asset.sizeBytes} bytes, ` +
            `limit ${maxBytes}), so nothing was downloaded.`);
    }
    let url = new URL(asset.url);
    for (let hop = 0; ; ++hop) {
        const response = await requestOnce(url, 'application/octet-stream', maxBytes, options);
        if (response.status >= 300 && response.status < 400 && response.headers.location) {
            if (hop >= MAX_REDIRECTS) {
                throw new UpdateRequestError('Too many redirects while downloading, so nothing was used.');
            }
            const next = new URL(response.headers.location, url);
            if (!isDownloadHost(next)) {
                throw new UpdateRequestError(`GitHub redirected the download to "${next.hostname}", not one of ` +
                    'its file servers, so nothing was downloaded.');
            }
            url = next;
            continue;
        }
        if (response.status !== 200) {
            throw statusError(response, asset.name);
        }
        if (asset.sizeBytes > 0 && response.body.length !== asset.sizeBytes) {
            throw new UpdateRequestError(`The download is incomplete (${response.body.length} of ${asset.sizeBytes} ` +
                'bytes): try again.');
        }
        return response.body;
    }
}

// ---- Source code of a release (the UD3 simulator is built from it, main/connection/simulator/SimBuild.ts) ----

const SOURCE_HOST = 'https://codeload.github.com';
const MAX_TREE_BYTES = 8 * 1024 * 1024;

export interface RepoTree {
    // Every file and folder of the repository at that version
    paths: Set<string>;
    // Other repositories it includes as folders (git submodules), with the commit it uses of each
    submodules: Array<{path: string, sha: string}>;
}

/** The list of files of a repository at a tag */
export async function fetchRepoTree(repo: RepoName, tag: string): Promise<RepoTree> {
    const base = testBase()?.origin ?? API_HOST;
    const url = new URL(`${base}/repos/${repoPath(repo)}/git/trees/${encodeURIComponent(tag)}?recursive=1`);
    const response = await requestOnce(url, 'application/vnd.github+json', MAX_TREE_BYTES);
    if (response.status !== 200) {
        throw statusError(response, `Version ${tag} of ${repo.owner}/${repo.repo}`);
    }
    let parsed: any;
    try {
        parsed = JSON.parse(response.body.toString('utf-8'));
    } catch (e) {
        throw new UpdateRequestError('GitHub\'s answer could not be read');
    }
    const entries: any[] = Array.isArray(parsed?.tree) ? parsed.tree : [];
    const tree: RepoTree = {paths: new Set(), submodules: []};
    for (const entry of entries) {
        if (typeof entry?.path !== 'string') {
            continue;
        }
        tree.paths.add(entry.path);
        if (entry.mode === '160000' && typeof entry.sha === 'string' && /^[0-9a-f]{40}$/.test(entry.sha)) {
            tree.submodules.push({path: entry.path, sha: entry.sha});
        }
    }
    return tree;
}

/** "https://github.com/owner/name(.git)" as a repository name; undefined for anything else */
export function parseGitHubRepoURL(text: string): RepoName | undefined {
    const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(text.trim());
    return match ? {owner: match[1], repo: match[2]} : undefined;
}

/**
 * The source code of a repository as a zip, straight from GitHub's archive server (no redirects are followed).
 * version: "refs/tags/<tag>" or a commit ID.
 */
export async function downloadSourceZip(repo: RepoName, version: string, maxBytes: number): Promise<Buffer> {
    if (!/^(refs\/tags\/[\w.+-]+|[0-9a-f]{40})$/.test(version)) {
        throw new UpdateRequestError(`"${version}" is not a version Teslaterm downloads, so nothing was downloaded.`);
    }
    const test = testBase();
    const url = new URL(test ? `${test.origin}/codeload/${repoPath(repo)}/zip/${version}` :
        `${SOURCE_HOST}/${repoPath(repo)}/zip/${version}`);
    const response = await requestOnce(url, 'application/zip', maxBytes);
    if (response.status !== 200) {
        throw statusError(response, `The source code of ${repo.owner}/${repo.repo}`);
    }
    return response.body;
}
