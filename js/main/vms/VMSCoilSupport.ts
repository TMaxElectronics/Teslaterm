import {
    CoilID,
    FEATURE_MIDI_VEL_GAIN,
    FEATURE_VMS_BURST,
    FEATURE_VMS_DELAY_BLOCK,
    FEATURE_VMS_NOISE_DEPTH,
    FEATURE_VMS_PORTAMENTO,
    FEATURE_VMS_RANGE_SCALE,
} from "../../common/constants";
import {EngineVMSFormat} from "../../common/PreviewEngines";
import {BlockId, FullVMSData} from "../../common/vms/VMS";
import {withoutDelayBlocks} from "../../common/vms/VMSDelays";
import {withoutBurst} from "../../common/vms/VMSRanges";
import {buildVMSMessages} from "../../common/vms/VMSWireFormat";
import {getOptionalUD3Connection} from "../connection/connection";
import {getSessionCoil} from "../connection/SessionCoils";

/** What the VMS of a coil's UD3 firmware can do (UD3 features); older firmware reports none of them */
export interface CoilVMSSupport {
    rangeScale: boolean;
    portamento: boolean;
    // Jumps happen at once, Delay blocks exist
    delayBlock: boolean;
    // The burst length (N pulses, then quiet)
    burst: boolean;
    // The noise percentage sets the depth of the jitter (older firmware: nearly on/off). The PC synth always has it, so
    // the twin of an older coil plays noise between 0 and 100 % weaker than the coil (SessionVMS says so)
    noiseDepth: boolean;
    // Note-on velocities are played × 1.27 (common/MidiVelocityGain.ts). The PC synth always does that, so the twin of
    // an older coil gets them scaled down (PreviewRouter)
    velocityGain: boolean;
}

// Current firmware: for the editor's own preview and coils that were never connected in this session
const CURRENT: CoilVMSSupport = {
    burst: true, delayBlock: true, noiseDepth: true, portamento: true, rangeScale: true, velocityGain: true,
};

// Last seen per coil of the session, for the PC twin of a coil that went offline
const lastSeen = new Map<number, CoilVMSSupport>();

export function vmsSupportOf(coil: CoilID): CoilVMSSupport {
    const session = getSessionCoil(coil)?.id;
    const connection = getOptionalUD3Connection(coil);
    if (connection) {
        const support: CoilVMSSupport = {
            burst: connection.getFeatureValue(FEATURE_VMS_BURST) === '1',
            delayBlock: connection.getFeatureValue(FEATURE_VMS_DELAY_BLOCK) === '1',
            noiseDepth: connection.getFeatureValue(FEATURE_VMS_NOISE_DEPTH) === '1',
            portamento: connection.getFeatureValue(FEATURE_VMS_PORTAMENTO) === '1',
            rangeScale: connection.getFeatureValue(FEATURE_VMS_RANGE_SCALE) === '1',
            velocityGain: connection.getFeatureValue(FEATURE_MIDI_VEL_GAIN) === '1',
        };
        if (session !== undefined) {
            lastSeen.set(session, support);
        }
        return support;
    }
    return lastSeen.get(session) || CURRENT;
}

/**
 * The blocks numbered 1, 2, 3 … without gaps (deleting presets or blocks leaves some). The UD3 only sends back the blocks
 * before the first empty place, so with gaps "Load from the UD3" failed.
 */
function withoutGaps(programs: FullVMSData): FullVMSData {
    const old = programs.flatMap((p) => p.maps.flatMap((m) => m.blocks.map((b) => b.uid)));
    const ids = new Map<BlockId, BlockId>([...new Set(old)].sort((a, b) => a - b).map((id, i) => [id, i + 1]));
    return programs.map((program) => ({...program, maps: program.maps.map((map) => ({
        ...map,
        blocks: map.blocks.map((block) => ({
            ...block,
            offBlock: ids.get(block.offBlock),
            outputBlocks: block.outputBlocks.map((id) => ids.get(id)).filter((id) => id !== undefined),
            uid: ids.get(block.uid),
        })),
        // No start block: none on the UD3 (0)
        startBlock: ids.get(map.startBlock) ?? 0,
    }))}));
}

/**
 * The upload frames as this coil's firmware reads them. The burst length goes as it is: firmware without it ignores
 * the value (the same bytes, so nothing needs to be sent again after a firmware update).
 */
export function vmsFramesFor(programs: FullVMSData, support: EngineVMSFormat): Buffer[] {
    return buildVMSMessages(withoutGaps(support.delayBlock ? programs : withoutDelayBlocks(programs)),
        {rangeScale: support.rangeScale});
}

/**
 * The frames for the PC twin of a coil. The PC synth is the current firmware, so it gets the coil's ranges (what the
 * coil reads of them) but keeps the Delay blocks: there they wait as the coil's converted Jumps do (sent as Jumps, the
 * PC synth would jump at once). For a coil without the burst length its writes are sent to a value the PC synth
 * ignores too, so the twin plays continuously like the coil.
 */
export function twinFramesFor(programs: FullVMSData, support: CoilVMSSupport): Buffer[] {
    return buildVMSMessages(support.burst ? programs : withoutBurst(programs), {rangeScale: support.rangeScale});
}
