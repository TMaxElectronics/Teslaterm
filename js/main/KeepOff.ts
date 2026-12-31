import {CoilID} from "../common/constants";
import {IPC_CONSTANTS_TO_MAIN} from "../common/IPCConstantsToMain";
import {MainIPC} from "./ipc/IPCProvider";

/*
 * The coils set to "Keep off". The window keeps the setting and leaves these coils out of arming and Start TR itself;
 * here "tr start" is refused for them whoever sends it (scripts too, CommandInterface.setTransientEnabled).
 */

let keptOff = new Set<CoilID>();

export function isKeptOff(coil: CoilID) {
    return keptOff.has(coil);
}

export function registerKeepOffIPC(ipc: MainIPC) {
    ipc.on(IPC_CONSTANTS_TO_MAIN.setKeptOff, (coils: CoilID[]) => keptOff = new Set(coils));
}
