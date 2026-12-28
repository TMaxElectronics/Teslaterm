import {withTimeout} from "../../common/helper";
import {FullVMSData} from "../../common/vms/VMS";
import {UD3Connection} from "../connection/types/UD3Connection";
import {vmsFramesFor, vmsSupportOf} from "./VMSCoilSupport";

// A frame counts as sent when the UD3 acknowledged it (MIN transport); no answer for this long fails the upload
const FRAME_TIMEOUT_MS = 3000;

/** Sends the presets to the coil. Rejects if a frame isn't acknowledged (connection lost, coil not answering). */
export async function sendBlocks(
    programs: FullVMSData, connection: UD3Connection, onProgress?: (current: number, total: number) => void,
) {
    await sendVMSFramesToUD(connection, vmsFramesFor(programs, vmsSupportOf(connection.getCoil())), onProgress);
}

export async function sendVMSFramesToUD(
    connection: UD3Connection, messages: Buffer[], onProgress?: (current: number, total: number) => void,
) {
    // No progress entries in the alarm list (user 2026-12-28): the caller logs the start, the end and failures
    for (let i = 0; i < messages.length; ++i) {
        await withTimeout(connection.sendVMSFrame(messages[i]), FRAME_TIMEOUT_MS, `VMS frame ${i + 1}`);
        onProgress?.(i + 1, messages.length);
    }
}
