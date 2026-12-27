import {app, NativeImage, nativeImage} from "electron";
import * as path from "path";

/*
 * The name of an installed build: "Teslaterm" ("productName" in the "build" section of package.json: program file,
 * installer, shortcuts, and here for the menus and dialogs of the system). Imported first by main_electron.ts.
 *
 * The user's data folder stays the one named after the "name" in package.json, "teslaterm", as before the rename:
 * %APPDATA%\teslaterm, ~/.config/teslaterm, ~/Library/Application Support/teslaterm. Electron names that folder after
 * the application, so it is written down here before the name changes; --user-data-dir still replaces it. That is also
 * why "productName" must not be at the top level of package.json: it would rename the folder everywhere.
 *
 * A run from the source folder is not touched at all.
 */

const APP_NAME = 'Teslaterm';

if (app.isPackaged) {
    const folder = app.getPath('userData');
    app.setName(APP_NAME);
    app.setPath('userData', folder);
}

/** Window options: Linux shows no icon for a window unless it is given one; elsewhere the program file has it */
export function windowIcon(): {icon?: NativeImage} {
    if (!app.isPackaged || process.platform !== 'linux') {
        return {};
    }
    const file = path.join(app.getAppPath(), 'assets', 'icon', 'PLACEHOLDER-icon.png');
    return {icon: nativeImage.createFromPath(file).resize({height: 256, width: 256})};
}
