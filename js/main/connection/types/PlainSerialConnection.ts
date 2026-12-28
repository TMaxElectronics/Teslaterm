import {SerialPort} from "serialport";
import {CoilID} from "../../../common/constants";
import {FlightEventType} from "../../../common/FlightRecorderTypes";
import {SynthType} from "../../../common/MediaTypes";
import {ISidConnection} from "../../sid/ISidConnection";
import {MINDataBuffer} from "../../min/MINConstants";
import {BootloadableConnection} from "../bootloader/bootloadable_connection";
import {getFlightRecorder} from "../flightrecorder/FlightRecorder";
import {connectSerialPort} from "./SerialMinConnection";
import {UD3Connection} from "./UD3Connection";

/**
 * Plain text terminal (very old firmware, or a UD3 in its bootloader: the bootloader talks raw serial).
 * Deprecated as a connection type of the connect screen since 5.0.0: only the firmware updater opens it. No music.
 */
export class PlainSerialConnection extends BootloadableConnection {
    private serialPort: SerialPort;
    private readonly baudrate: number;
    private readonly port: string;

    constructor(coil: CoilID, port: string, baudrate: number) {
        super(coil);
        this.baudrate = baudrate;
        this.port = port;
    }

    public async connect(): Promise<void> {
        this.serialPort = await connectSerialPort(this.port, this.baudrate);
        this.serialPort.on('data', (data: Buffer) => {
            getFlightRecorder(this.getCoil()).addEvent(FlightEventType.data_from_ud3, data);
            if (this.isBootloading()) {
                this.bootloaderCallback(data);
                return;
            }
            for (const terminal of this.terminalCallbacks.values()) {
                terminal.callback(data);
            }
        });
    }

    public releaseResources() {
        if (this.serialPort) {
            if (this.serialPort.isOpen) {
                this.serialPort.close();
            }
            this.serialPort.destroy();
            this.serialPort = undefined;
        }
    }

    public async sendVMSFrame() {
        throw new Error('VMS is not supported for plain serial connections');
    }

    public async readVMSFrames(): Promise<Buffer[]> {
        throw new Error('VMS readback is not supported for plain serial connections');
    }

    public async sendDisconnectData(): Promise<void> {
        await this.sendTelnet(Buffer.from("tterm stop"));
    }

    public getSidConnection(): ISidConnection {
        // TODO add support for returning undefined here
        return undefined;
    }

    public resetWatchdog(): void {
        // NOP
    }

    public async sendMidi(data: Buffer): Promise<void> {
    }

    public async sendTelnet(data: Buffer): Promise<void> {
        await this.sendAsync(data);
    }

    public async setSynthImpl(type: SynthType): Promise<void> {
        // NOP: no music over plain serial
    }

    public tick(): void {
        // NOP
    }

    public getUDName(): string | undefined {
        return undefined;
    }

    public sendBootloaderData(data: MINDataBuffer): Promise<void> {
        return this.sendAsync(Buffer.from([...data]));
    }

    public getFTPAddress(): string | undefined {
        return undefined;
    }

    private async sendAsync(rawData: Buffer): Promise<void> {
        return new Promise<void>((res, rej) => {
            getFlightRecorder(this.getCoil()).addEvent(FlightEventType.data_to_ud3, rawData);
            this.serialPort.write(rawData, err => {
                if (err) {
                    getFlightRecorder(this.getCoil()).addEventString(FlightEventType.transmit_error, err.message);
                    rej(err);
                } else {
                    res();
                }
            });
        });
    }
}

export function createPlainSerialConnection(coil: CoilID, port: string, baudrate: number): UD3Connection {
    return new PlainSerialConnection(coil, port, baudrate);
}
