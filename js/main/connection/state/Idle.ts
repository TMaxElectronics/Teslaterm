import {CoilID, CONNECTION_TYPE_DESCS, UD3ConnectionType} from "../../../common/constants";
import {ensureSimulator} from "../simulator/Simulator";
import {addressFromString} from "../../../common/ConnectionConfig";
import {ConnectionStatus} from "../../../common/IPCConstantsToRenderer";
import {
    SerialConnectionOptions,
    UD3ConnectionOptions,
    UDPConnectionOptions,
} from "../../../common/SingleConnectionOptions";
import {ipcs} from "../../ipc/IPCProvider";
import {getCoils, getConnectionState, setConnectionState} from "../connection";
import {connectDone} from "../ConnectSteps";
import {clearFibernetLink} from "../FibernetLink";
import {getSessionCoil} from "../SessionCoils";
import {resetAlarms} from "../telemetry/Alarms";
import {createPlainSerialConnection} from "../types/PlainSerialConnection";
import {createMinSerialConnection} from "../types/SerialMinConnection";
import {collectSerialConnectionSuggestions, collectUDPConnectionSuggestions} from "../types/Suggestions";
import {TerminalHandle, UD3Connection} from "../types/UD3Connection";
import {createMinUDPConnection} from "../types/UDPMinConnection";
import {Connecting} from "./Connecting";
import {IConnectionState} from "./IConnectionState";

export class Idle implements IConnectionState {
    private readonly options: UD3ConnectionOptions;
    // Setting up the connection can take minutes (the first simulated coil downloads or builds the simulator)
    private preparing = false;

    constructor(args: UD3ConnectionOptions) {
        this.options = args;
    }

    public async connect(id: CoilID) {
        if (this.preparing) {
            return;
        }
        this.preparing = true;
        try {
            setConnectionState(id, this);
            const connection = await this.createConnection(id);
            // Not if the coils were closed meanwhile (the number may belong to another coil by now)
            if (connection && getConnectionState(id) === this) {
                setConnectionState(id, new Connecting(connection, this, this));
            }
        } finally {
            this.preparing = false;
        }
    }

    public getActiveConnection(): UD3Connection | undefined {
        return undefined;
    }

    public getConnectionStatus(): ConnectionStatus {
        return ConnectionStatus.IDLE;
    }

    public async disconnectFromCoil(): Promise<Idle> {
        return this;
    }

    public tickFast(): IConnectionState {
        return this;
    }

    public tickSlow() {
    }

    private async createConnection(coil: CoilID): Promise<UD3Connection | undefined> {
        resetAlarms(coil);
        try {
            return await createUD3Connection(coil, this.options);
        } catch (e) {
            if (getConnectionState(coil) !== this) {
                return undefined;
            }
            connectDone(coil);
            ipcs.connectionUI.sendConnectionError(coil, e instanceof Error ? e.message : String(e));
            return undefined;
        }
    }
}

/** The connection object for these options (not connected yet). Throws if the device can't be found */
export async function createUD3Connection(coil: CoilID, options: UD3ConnectionOptions): Promise<UD3Connection> {
    const type = options.connectionType;
    // Whatever an earlier connection of this coil number learned about its Fibernet is over
    clearFibernetLink(coil);
    udpAddresses.delete(coil);
    switch (type) {
        case UD3ConnectionType.serial_plain:
            return connectSerial(coil, options.options, createPlainSerialConnection);
        case UD3ConnectionType.serial_min:
            return connectSerial(coil, options.options, createMinSerialConnection);
        case UD3ConnectionType.udp_min:
            return connectUDP(coil, options.options);
        case UD3ConnectionType.sim_min:
        case UD3ConnectionType.sim_fibernet: {
            const {address, port} = await ensureSimulator(coil, type, options.options);
            return createMinUDPConnection(coil, port, address);
        }
        default:
            throw new Error(
                `Connection type "${CONNECTION_TYPE_DESCS.get(type)}" (${type}) is currently not supported`,
            );
    }
}

async function connectSerial(
    coil: CoilID,
    options: SerialConnectionOptions,
    create: (coil: CoilID, port: string, baudrate: number) => UD3Connection,
): Promise<UD3Connection> {
    if (options.autoconnect && options.autoVendorID && options.autoProductID) {
        for (const port of await collectSerialConnectionSuggestions()) {
            if (port.vendorID === options.autoVendorID && port.productID === options.autoProductID) {
                return create(coil, port.path, options.baudrate);
            }
        }
        throw new Error("Did not find device with specified product/vendor ID");
    } else {
        return create(coil, options.serialPort, options.baudrate);
    }
}

/** The address of a network UD3 (by name: found by the UD3 search, with the card it answered on). Throws if not found */
export async function resolveUDPAddress(options: UDPConnectionOptions): Promise<{address: string, foundOn?: string}> {
    if (options.useDesc) {
        for (const port of await collectUDPConnectionSuggestions()) {
            if (port.desc === options.remoteDesc) {
                return {address: port.remoteIP, foundOn: port.localAddress};
            }
        }
        throw new Error("Did not find UD3 with specified name");
    } else {
        return {address: addressFromString(options.remoteIP)};
    }
}

// Where each coil was connected to last
const udpAddresses = new Map<CoilID, {address: string, port: number}>();

/**
 * The same UD3 twice: only known here if a coil is given by its name (the connect screen compares what it can, see
 * sameCoilAs). The coil whose address is known last is refused, the other one goes on.
 */
function checkNotOpenYet(coil: CoilID, address: string, port: number) {
    if (!getSessionCoil(coil)) {
        // The firmware updater's
        return;
    }
    for (const other of getCoils()) {
        const known = udpAddresses.get(other);
        if (other !== coil && known?.address === address && known.port === port &&
            getConnectionState(other).getConnectionStatus() !== ConnectionStatus.IDLE) {
            const [first, second] = [Math.min(coil, other) + 1, Math.max(coil, other) + 1];
            throw new Error(`Coil ${first} and coil ${second} are the same UD3 (${address} port ${port}): ` +
                'remove one or change its address.');
        }
    }
    udpAddresses.set(coil, {address, port});
}

async function connectUDP(coil: CoilID, options: UDPConnectionOptions) {
    const {address, foundOn} = await resolveUDPAddress(options);
    checkNotOpenYet(coil, address.trim(), options.udpMinPort);
    return createMinUDPConnection(coil, options.udpMinPort, address, foundOn, true);
}
