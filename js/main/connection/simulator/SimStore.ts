import {createHash} from "crypto";
import {app} from "electron";
import fs from "fs";
import path from "path";
import {SimBuildInfo, SimChoice} from "../../../common/SimProgram";
import {SimConnectionOptions} from "../../../common/SingleConnectionOptions";
import {cleanVersion} from "../../../common/UpdateTypes";
import {userDataFolder} from "../../DataFolder";

/*
 * The simulators Teslaterm got or built, in its user data folder: one folder per UD3 release
 * (simulator/releases/<version>) and one per UD3 source folder (simulator/folders/<hash of its path>), each with the
 * program (ud3sim) and what it was made from (build-info.json).
 *
 * Teslaterm versions from before the choice of a simulator had only one (simulator/build). It is copied to its new place
 * once and stays where it is, for those versions.
 */

export function choiceFolder(choice: SimChoice): string {
    if (choice.kind === 'release') {
        const version = cleanVersion(choice.version);
        if (!version) {
            throw new Error(`"${choice.version}" is not a UD3 release.`);
        }
        return userDataFolder('simulator', 'releases', version);
    }
    const folder = path.resolve(choice.folder);
    const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
    return userDataFolder('simulator', 'folders', createHash('sha256').update(key).digest('hex').substring(0, 16));
}

/** The program, as a path for Simulator.ts (on Windows a Linux program that runs in WSL) */
export function choiceProgram(choice: SimChoice) {
    return path.join(choiceFolder(choice), 'ud3sim');
}

export function infoFile(folder: string) {
    return path.join(folder, 'build-info.json');
}

function readInfoIn(folder: string): SimBuildInfo | undefined {
    try {
        const info = JSON.parse(fs.readFileSync(infoFile(folder), 'utf8'));
        return (info?.kind === 'release' || info?.kind === 'folder') && typeof info.version === 'string' &&
            fs.existsSync(path.join(folder, 'ud3sim')) ? info : undefined;
    } catch (e) {
        return undefined;
    }
}

/** What the simulator was made from; undefined if there is none yet */
export function readInfo(choice: SimChoice): SimBuildInfo | undefined {
    return readInfoIn(choiceFolder(choice));
}

export function downloadedReleases(): string[] {
    try {
        return fs.readdirSync(userDataFolder('simulator', 'releases'))
            .filter((version) => cleanVersion(version) === version && readInfo({kind: 'release', version}));
    } catch (e) {
        return [];
    }
}

function oldChoice(info: SimBuildInfo | undefined): SimChoice | undefined {
    if (info?.kind === 'release' && cleanVersion(info.version)) {
        return {kind: 'release', version: cleanVersion(info.version)};
    }
    return info?.kind === 'folder' && info.folder ? {folder: info.folder, kind: 'folder'} : undefined;
}

/** Takes over the one simulator of older Teslaterm versions */
export function adoptOldSimulator() {
    const old = userDataFolder('simulator', 'build');
    const choice = oldChoice(readInfoIn(old));
    try {
        if (choice && !readInfo(choice)) {
            const folder = choiceFolder(choice);
            fs.mkdirSync(folder, {recursive: true});
            fs.copyFileSync(path.join(old, 'ud3sim'), path.join(folder, 'ud3sim'));
            fs.copyFileSync(infoFile(old), infoFile(folder));
        }
    } catch (e) {
        console.warn('Taking over the simulator of an older version', e);
    }
}

export function isUD3Source(folder: string) {
    return fs.existsSync(path.join(folder, 'simulator', 'Makefile'));
}

/** The UD3 source folder used last, else a UD3 clone next to (or in) Teslaterm's source folder; '' if there is none */
export function findSourceFolder(lastUsed: string | undefined): string {
    const candidates = [lastUsed];
    if (!app.isPackaged) {
        const appFolder = app.getAppPath();
        candidates.push(path.join(appFolder, '..', 'UD3'), path.join(appFolder, 'UD3'));
    }
    const found = candidates.filter((folder) => folder).find(isUD3Source);
    return found ? path.resolve(found) : '';
}

/** What a coil saved by an older Teslaterm with the simulator "Built by Teslaterm" used: the choice that is the same */
export function choiceOfOlderVersion(lastFolder: string | undefined): Partial<SimConnectionOptions> {
    const built = oldChoice(readInfoIn(userDataFolder('simulator', 'build')));
    if (built?.kind === 'release') {
        return {release: built.version, simSource: 'release'};
    }
    const sourceFolder = built?.folder ?? findSourceFolder(lastFolder);
    return sourceFolder ? {simSource: 'folder', sourceFolder} : {simSource: 'release'};
}
