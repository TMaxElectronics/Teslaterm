import {CoilID, FEATURE_PROTOCOL_VERSION, FEATURE_TIMEBASE, FEATURE_TIMECOUNT} from "../../../common/constants";
import {MediaFileType, SynthType, synthTypeFor} from "../../../common/MediaTypes";
import {Endianness, to_ud3_time, withTimeout} from "../../../common/helper";
import {config} from "../../init";
import {ISidConnection} from "../../sid/ISidConnection";
import {getCoilCommands} from "../connection";

export function toCommandID(type: SynthType): number {
    switch (type) {
        case SynthType.NONE:
            return 0;
        case SynthType.MIDI:
            return 1;
        case SynthType.SID:
            return 2;
    }
    throw new Error("Unknown synth type: " + type);
}

export enum TerminalHandle {
    automatic,
    manual,
}

export interface TerminalData {
    readonly callback: (data: Buffer) => void;
}

export abstract class UD3Connection {
    // TODO simplify a bit?
    protected terminalCallbacks: Map<TerminalHandle, TerminalData> = new Map<TerminalHandle, TerminalData>();
    protected lastSynthType: SynthType = SynthType.NONE;
    // The synth type being sent (not acknowledged yet)
    protected pendingSynth: {type: SynthType, sent: Promise<void>} | undefined;
    private readonly coil: CoilID;

    constructor(coil: CoilID) {
        this.coil = coil;
    }

    public abstract sendTelnet(data: Buffer, handle: TerminalHandle): Promise<void>;

    public abstract sendMidi(data: Buffer): Promise<void>;

    public abstract sendVMSFrame(frames: Buffer): Promise<void>;

    /** Read the VMS preset flash from a MIN-capable connection. */
    public abstract readVMSFrames(): Promise<Buffer[]>;

    public abstract getSidConnection(): ISidConnection;

    public abstract connect(): Promise<void>;

    public async disconnect() {
        try {
            await withTimeout(this.sendDisconnectData(), 500, "Disconnect data");
        } catch (e) {
            console.log("While disconnecting: ", e);
        }
        try {
            this.releaseResources();
        } catch (e) {
            console.log("While releasing connection resources: ", e);
        }
    }

    /**
     * The connection was lost and will be opened again. As disconnect(), unless the connection can prove after
     * reconnecting that the UD3 kept running (see sessionResumed): then the UD3 is told nothing, so it keeps its state.
     */
    public async suspend(): Promise<void> {
        await this.disconnect();
    }

    /**
     * After connect() on a connection that was suspended: the UD3 proved that it is still in the session it had
     * before the connection was lost (it did not restart, its terminals are still open). Only then may the
     * settings it holds be taken as known.
     */
    public sessionResumed(): boolean {
        return false;
    }

    /** After sessionResumed() turned out wrong: opens the terminals and asks for the info as connect() does */
    public async reopenSession(): Promise<void> {
        // Only connections that can resume
    }

    public abstract sendDisconnectData(): Promise<void>;

    public abstract releaseResources(): void;

    public abstract resetWatchdog(): void;

    public abstract tick(): void;

    public abstract getUDName(): string | undefined;

    /** Asks the UD3 for its name and ID again (after ud_name was changed); connections without that do nothing */
    public async requestInfo(): Promise<void> {
        // Only MIN connections have the info event
    }

    public getCoil() {
        return this.coil;
    }

    public commands() {
        return getCoilCommands(this.getCoil());
    }

    public async startTerminal(id: TerminalHandle, dataCallback: (data: Buffer) => void) {
        this.terminalCallbacks.set(id, {callback: dataCallback});
    }

    public async closeTerminal(handle: TerminalHandle): Promise<void> {
        this.terminalCallbacks.delete(handle);
    }

    public getFeatureValue(feature: string): string {
        return config.defaultUDFeatures.get(feature);
    }

    /**
     * The UD3's unique ID (the PSoC's die ID, sent in its info event), as 16 hex digits. Undefined if the connection
     * doesn't report one (no MIN, or firmware that leaves it empty).
     */
    public getUID(): string | undefined {
        return undefined;
    }

    public getProtocolVersion() {
        return Number.parseFloat(this.getFeatureValue(FEATURE_PROTOCOL_VERSION));
    }

    /** SID frames handed over for sending that still wait for the link (backpressure for the SID player) */
    public getPendingSIDFrames(): number {
        return 0;
    }

    public toUD3Time(now: number) {
        const timebase = Number(this.getFeatureValue(FEATURE_TIMEBASE));
        const direction = this.getFeatureValue(FEATURE_TIMECOUNT);
        if (direction === "up" || direction === "down") {
            return to_ud3_time(now, timebase, direction, Endianness.BIG_ENDIAN);
        } else {
            return to_ud3_time(now, timebase, "down", Endianness.BIG_ENDIAN);
        }
    }

    public async setSynthByFiletype(type: MediaFileType, onlyIfMismatched: boolean) {
        await this.setSynth(synthTypeFor(type), onlyIfMismatched);
    }

    public async setSynth(type: SynthType, onlyIfMismatched: boolean): Promise<boolean> {
        if (!onlyIfMismatched || type !== this.lastSynthType) {
            if (onlyIfMismatched && this.pendingSynth?.type === type) {
                // Already on its way (every message of a burst asks for it)
                await this.pendingSynth.sent;
                return true;
            }
            const pending = {sent: this.setSynthImpl(type), type};
            this.pendingSynth = pending;
            try {
                await pending.sent;
                if (this.pendingSynth === pending) {
                    this.lastSynthType = type;
                }
            } finally {
                if (this.pendingSynth === pending) {
                    this.pendingSynth = undefined;
                }
            }
            return true;
        } else {
            return false;
        }
    }

    public clearLastSynth() {
        this.lastSynthType = undefined;
        this.pendingSynth = undefined;
    }

    protected abstract setSynthImpl(type: SynthType): Promise<void>;
}
