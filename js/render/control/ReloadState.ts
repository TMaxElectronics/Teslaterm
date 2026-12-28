import {CoilID} from "../../common/constants";
import {CoilUIState} from "./CoilModel";
import {AlarmEntry, PlayMode} from "./ScreenModel";

/*
 * What only the window knows (the main process has the rest), kept for a reload of the window while coils are open
 * (Ctrl+R, or a crashed window that is loaded again). The session storage belongs to the window: it survives a reload,
 * and is gone once Teslaterm quits. Only used if the main process says that coils are open (App.tsx).
 */

const STORAGE_KEY = 'tt.main-screen';

export interface ReloadState {
    alarms: AlarmEntry[];
    coilUI: Array<[CoilID, CoilUIState]>;
    connected?: CoilID[];
    // Standard view: all tracks play the first preset
    forceDefault: boolean;
    mode: PlayMode;
    showMode: boolean;
    // The song (MixerSnapshot.songLoad) the coil mutes belong to
    songLoad?: number;
    trTargets: CoilID[];
}

export function saveReloadState(state: ReloadState) {
    try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
        // Only for a reload
    }
}

export function loadReloadState(): ReloadState | undefined {
    try {
        const state: ReloadState | null = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null');
        return state ? {...state, alarms: state.alarms.map((a) => ({...a, time: new Date(a.time)}))} : undefined;
    } catch (e) {
        return undefined;
    }
}
