import {app} from "electron";
import * as fs from "fs";
import * as path from "path";

/*
 * Where Teslaterm keeps its own settings files (tt-ui-config.json, config.ini).
 *
 * - Started from the source folder (npm start, VS Code): the working directory, as always.
 * - An installed or unpacked build (app.isPackaged): the user's data folder (app.getPath('userData'), e.g.
 *   %APPDATA%\teslaterm, ~/.config/teslaterm, ~/Library/Application Support/teslaterm). An installed program must
 *   not write into its program folder, and the working directory of a program started from a menu is no place for
 *   settings. Builds from before this (the zip releases) kept the files in the working directory: such a file is
 *   copied over once, when the data folder has none yet; the old file is left where it is.
 *
 * Everything else Teslaterm writes by itself already goes to the user's data folder (error log, caches, downloads,
 * simulator files) or to Documents/Teslaterm (firmware files), or where a save dialog says.
 */

const adopted = new Set<string>();

export function isInstalledBuild() {
    return app.isPackaged;
}

/** Folder for things Teslaterm builds or downloads for itself (always the user's data folder) */
export function userDataFolder(...parts: string[]) {
    return path.join(app.getPath('userData'), ...parts);
}

/** The path of one of Teslaterm's settings files */
export function settingsFile(name: string): string {
    if (!isInstalledBuild()) {
        return name;
    }
    const folder = app.getPath('userData');
    const file = path.join(folder, name);
    if (!adopted.has(name)) {
        adopted.add(name);
        try {
            fs.mkdirSync(folder, {recursive: true});
            const old = path.resolve(name);
            if (old !== file && !fs.existsSync(file) && fs.existsSync(old) && fs.statSync(old).isFile()) {
                fs.copyFileSync(old, file);
                console.log(`Settings file ${old} copied to ${file}`);
            }
        } catch (e) {
            console.warn(`Could not prepare the settings file ${file}:`, e);
        }
    }
    return file;
}
