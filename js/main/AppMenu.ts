import {app, BrowserWindow, Menu, MenuItemConstructorOptions} from "electron";

/*
 * The application menu, in place of Electron's default one. On Windows and Linux it is never visible: it is only there
 * for its keys. Electron's default menu also reloads (Ctrl+R) or closes (Ctrl+W) the window and zooms it (Ctrl and
 * plus, minus, 0), which must not happen by accident during a show. Copy, paste, undo etc. in text fields work without
 * a menu there; on macOS they need the Edit menu.
 *
 * Reload and the developer tools only exist in a run from the source folder.
 */

function menuTemplate(): MenuItemConstructorOptions[] {
    const view: MenuItemConstructorOptions[] = [{role: 'togglefullscreen'}];
    if (!app.isPackaged) {
        view.push({role: 'reload'}, {role: 'forceReload'}, {role: 'toggleDevTools'});
    }
    const viewMenu: MenuItemConstructorOptions = {label: 'View', submenu: view};
    return process.platform === 'darwin' ? [{role: 'appMenu'}, {role: 'editMenu'}, viewMenu] : [viewMenu];
}

/** Before the app is ready: Electron then doesn't make its default menu */
export function setAppMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate()));
}

/** For every window: no menu bar, not even with Alt (which shows one that is hidden automatically) */
export function hideMenuBar(window: BrowserWindow) {
    window.setAutoHideMenuBar(false);
    window.setMenuBarVisibility(false);
}
