import {isSimulatorType, UD3ConnectionType} from "./constants";
import {AdvancedOptions} from "./Options";
import {
    SerialConnectionOptions,
    SimConnectionOptions,
    UD3ConnectionOptions,
    UDPConnectionOptions,
} from "./SingleConnectionOptions";

/**
 * Everything needed to connect to one coil. Options for both transport types are kept, so switching the type back and
 * forth in the UI does not lose what was entered for the other one. Only the options for `type` are used to connect.
 */
export interface ConnectionTarget {
    type: UD3ConnectionType;
    serialOptions: SerialConnectionOptions;
    udpOptions: UDPConnectionOptions;
    // Simulated Coil (both simulator types)
    simOptions: SimConnectionOptions;
}

/** A single coil the user saved for quick access. */
export interface Favourite {
    id: string;
    name: string;
    target: ConnectionTarget;
}

/** A saved list of coils plus the extra services (MIDI, NetSID, X-Touch) to start with them, e.g. for a show. */
export interface ConnectionSetup {
    id: string;
    name: string;
    targets: ConnectionTarget[];
    advanced: AdvancedOptions;
}

/** Sent by the connect screen: connect to all of these coils (show mode if more than one). */
export interface ConnectRequest {
    targets: ConnectionTarget[];
    advanced: AdvancedOptions;
}

function isBlankText(s: string | undefined) {
    return !s || s.trim().length === 0;
}

export const DEFAULT_BAUDRATE = 460_800;
export const DEFAULT_UDP_PORT = 1337;
// CH340 USB-serial converter
export const DEFAULT_USB_VENDOR = "1a86";
export const DEFAULT_USB_PRODUCT = "7523";

export function makeDefaultSerialOptions(serialPort: string = ''): SerialConnectionOptions {
    return {
        autoProductID: DEFAULT_USB_PRODUCT,
        autoVendorID: DEFAULT_USB_VENDOR,
        autoconnect: false,
        baudrate: DEFAULT_BAUDRATE,
        serialPort,
    };
}

export function makeDefaultUDPOptions(): UDPConnectionOptions {
    return {remoteDesc: '', remoteIP: '', udpMinPort: DEFAULT_UDP_PORT, useDesc: false};
}

export function makeDefaultSimOptions(): SimConnectionOptions {
    return {
        cachedCoil: '', cachedCoilID: '', configFile: '', configSource: 'default', ownProgram: false, program: '',
        release: '',
        simSource: 'release', sourceFolder: '', writeBack: false, wslDistro: '',
    };
}

/** Which simulator runs a simulated coil (the "Simulator" field), without the settings it starts with */
export type SimulatorChoice = Pick<
    SimConnectionOptions, 'ownProgram' | 'program' | 'release' | 'simSource' | 'sourceFolder' | 'wslDistro'
>;

/** The choice of these options, for another coil (what isn't in use is left out); undefined if a path is missing */
export function getSimulatorChoice(options: Partial<SimConnectionOptions> | undefined): SimulatorChoice | undefined {
    const {ownProgram, program, release, simSource, sourceFolder, wslDistro} = {...makeDefaultSimOptions(), ...options};
    const none = {ownProgram: false, program: '', release: '', simSource: 'release', sourceFolder: '', wslDistro: ''} as const;
    if (ownProgram) {
        return isBlankText(program) ? undefined : {...none, ownProgram, program, wslDistro};
    } else if (simSource === 'folder') {
        return isBlankText(sourceFolder) ? undefined : {...none, simSource, sourceFolder};
    }
    return {...none, release};
}

export function sameSimulatorChoice(a: SimulatorChoice | undefined, b: SimulatorChoice | undefined): boolean {
    return a === b || (!!a && !!b && Object.keys(a).every((key) => a[key] === b[key]));
}

/** No simulator was ever chosen in these options (one kept for later, behind another choice, counts as chosen) */
export function hasNoSimulatorChoice(options: SimConnectionOptions): boolean {
    return !options.ownProgram && options.simSource === 'release' && isBlankText(options.release) &&
        isBlankText(options.program) && isBlankText(options.sourceFolder);
}

export function makeDefaultTarget(serialPort: string = ''): ConnectionTarget {
    return {
        serialOptions: makeDefaultSerialOptions(serialPort),
        simOptions: makeDefaultSimOptions(),
        type: UD3ConnectionType.serial_min,
        udpOptions: makeDefaultUDPOptions(),
    };
}

/** Simulator options saved before Teslaterm could build the simulator itself name their program: they keep it */
export function fixSimOptions(options: Partial<SimConnectionOptions> | undefined): SimConnectionOptions {
    const fixed = {...makeDefaultSimOptions(), ...options};
    if (options?.ownProgram === undefined) {
        fixed.ownProgram = !isBlankText(fixed.program);
    }
    return fixed;
}

/** Fills in missing fields, e.g. for config files written by older versions. */
export function fixTarget(target: Partial<ConnectionTarget> | undefined, serialPort: string = ''): ConnectionTarget {
    const defaults = makeDefaultTarget(serialPort);
    return {
        serialOptions: {...defaults.serialOptions, ...target?.serialOptions},
        simOptions: fixSimOptions(target?.simOptions),
        type: target?.type ?? defaults.type,
        udpOptions: {...defaults.udpOptions, ...target?.udpOptions},
    };
}

export function toUD3Options(target: ConnectionTarget): UD3ConnectionOptions {
    if (target.type === UD3ConnectionType.udp_min) {
        return {connectionType: target.type, options: {...target.udpOptions}};
    } else if (isSimulatorType(target.type)) {
        return {connectionType: target.type, options: fixSimOptions(target.simOptions)};
    } else {
        return {connectionType: target.type, options: {...target.serialOptions}};
    }
}

export function fromUD3Options(options: UD3ConnectionOptions): ConnectionTarget {
    const base = makeDefaultTarget();
    if (options.connectionType === UD3ConnectionType.udp_min) {
        return {...base, type: options.connectionType, udpOptions: {...base.udpOptions, ...options.options}};
    } else if (isSimulatorType(options.connectionType)) {
        return {...base, simOptions: fixSimOptions(options.options as SimConnectionOptions), type: options.connectionType};
    } else {
        return {...base, type: options.connectionType, serialOptions: {...base.serialOptions, ...options.options}};
    }
}

const isBlank = isBlankText;

/** Why a coil saved with the deprecated type can't be connected to (CONNECTION_TYPE_INFO) */
export const PLAIN_SERIAL_PROBLEM =
    'Plain serial is only supported via an external terminal: choose "USB / Serial" or use a terminal program.';

/** @return undefined if the target can be connected to, otherwise a human-readable reason why not */
export function getTargetProblem(target: ConnectionTarget): string | undefined {
    return target.type === UD3ConnectionType.serial_plain ? PLAIN_SERIAL_PROBLEM : getSettingsProblem(target);
}

/** What is missing in the target's settings. The firmware updater still works with plain serial, so it only asks this */
export function getSettingsProblem(target: ConnectionTarget): string | undefined {
    if (target.type === UD3ConnectionType.udp_min) {
        const udp = target.udpOptions;
        if (udp.useDesc ? isBlank(udp.remoteDesc) : isBlank(udp.remoteIP)) {
            return udp.useDesc ? 'Enter the UD3 name' : 'Enter the IP address';
        }
        if (!(udp.udpMinPort > 0 && udp.udpMinPort < 65536)) {
            return 'Enter a valid port (1 - 65535)';
        }
    } else if (isSimulatorType(target.type)) {
        const sim = target.simOptions;
        if (sim.ownProgram && isBlank(sim.program)) {
            return 'Choose the simulator executable (ud3sim)';
        }
        if (!sim.ownProgram && sim.simSource === 'folder' && isBlank(sim.sourceFolder)) {
            return 'Choose the folder of the UD3 source';
        }
        if (sim.configSource === 'file' && isBlank(sim.configFile)) {
            return 'Choose the settings file';
        }
    } else {
        const serial = target.serialOptions;
        if (serial.autoconnect) {
            if (isBlank(serial.autoVendorID) || isBlank(serial.autoProductID)) {
                return 'Enter the USB vendor and product ID';
            }
        } else if (isBlank(serial.serialPort)) {
            return 'Choose a serial port';
        }
        if (!(serial.baudrate > 0)) {
            return 'Enter a valid baud rate';
        }
    }
    return undefined;
}

/** Short one-line description of where the target connects to, e.g. "COM3" or "192.168.0.50:1337" */
export function describeTarget(target: ConnectionTarget): string {
    if (isSimulatorType(target.type)) {
        const sim = target.simOptions;
        const what = target.type === UD3ConnectionType.sim_fibernet ? 'Simulated Coil (Fibernet)' : 'Simulated Coil';
        if (sim.configSource === 'cached' && !isBlank(sim.cachedCoil)) {
            return `${what}: ${sim.cachedCoil.trim()}`;
        }
        if (sim.configSource === 'file' && !isBlank(sim.configFile)) {
            return `${what}: ${sim.configFile.trim().split(/[\\/]/).pop()}`;
        }
        return `${what}: ${sim.configSource === 'small' ? 'small coil (demo)' :
            sim.configSource === 'empty' ? 'empty EEPROM' : 'default settings'}`;
    }
    if (target.type === UD3ConnectionType.udp_min) {
        const udp = target.udpOptions;
        const where = udp.useDesc ? `"${udp.remoteDesc.trim()}"` : udp.remoteIP.trim();
        if (isBlank(udp.useDesc ? udp.remoteDesc : udp.remoteIP)) {
            return 'New coil';
        }
        return udp.udpMinPort === DEFAULT_UDP_PORT || udp.useDesc ? where : `${where}:${udp.udpMinPort}`;
    } else {
        const serial = target.serialOptions;
        if (serial.autoconnect) {
            return `USB ${serial.autoVendorID}:${serial.autoProductID}`;
        }
        return isBlank(serial.serialPort) ? 'New coil' : serial.serialPort.trim();
    }
}

/** Do both targets connect to the same coil in the same way? Ignores the options of the unused transport type. */
export function targetsEqual(a: ConnectionTarget, b: ConnectionTarget): boolean {
    if (a.type !== b.type) {
        return false;
    }
    const [optsA, optsB]: object[] = a.type === UD3ConnectionType.udp_min ?
        [a.udpOptions, b.udpOptions] :
        isSimulatorType(a.type) ? [a.simOptions, b.simOptions] : [a.serialOptions, b.serialOptions];
    const keys = new Set([...Object.keys(optsA), ...Object.keys(optsB)]);
    for (const key of keys) {
        const [valA, valB] = [optsA[key], optsB[key]];
        const norm = (v: any) => typeof v === 'string' ? v.trim() : v;
        if (norm(valA) !== norm(valB)) {
            return false;
        }
    }
    return true;
}

export interface ConnectionTypeInfo {
    type: UD3ConnectionType;
    label: string;
    hint: string;
    // Listed, but can't be chosen (the hint says why)
    deprecated?: boolean;
}

/** User-facing names and explanations of the connection types, in the order they should be offered */
export const CONNECTION_TYPE_INFO: ConnectionTypeInfo[] = [
    {
        hint: 'A UD3 connected to this computer by USB or a serial adapter (the usual way).',
        label: 'USB / Serial',
        type: UD3ConnectionType.serial_min,
    },
    {
        hint: 'A UD3 on the network, e.g. through a Fibernet interface.',
        label: 'Network (UDP)',
        type: UD3ConnectionType.udp_min,
    },
    {
        // Deprecated in 5.0.0: only saved coils still have it, and the firmware updater uses it for the bootloader
        deprecated: true,
        hint: 'Only supported via external terminal.',
        label: 'Serial, plain text (legacy)',
        type: UD3ConnectionType.serial_plain,
    },
    {
        hint: 'A coil without hardware: the real UD3 firmware runs as a program on this computer.',
        label: 'Simulated Coil',
        type: UD3ConnectionType.sim_min,
    },
];

/** The simulator types are one entry ("Simulated Coil"): behind a Fibernet or not is an option of it */
export function getConnectionTypeInfo(type: UD3ConnectionType): ConnectionTypeInfo {
    const listed = isSimulatorType(type) ? UD3ConnectionType.sim_min : type;
    return CONNECTION_TYPE_INFO.find((info) => info.type === listed) || CONNECTION_TYPE_INFO[0];
}

export function makeId(): string {
    return Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 10);
}

/** The address in "name (address)" */
export function addressFromString(input: string): string {
    const suffixStart = input.lastIndexOf(" (");
    if (suffixStart >= 0 && input[input.length - 1] === ")") {
        return input.substring(suffixStart + 2, input.length - 1);
    } else {
        return input;
    }
}

/**
 * Whether two targets reach the same UD3: same IP (or name) and UDP port, or the same serial port (MIN and plain serial
 * on one port too). Connecting to one coil twice is refused (connect screen). Undefined if they are different.
 * found: the UD3s on the network (UD3 search), to compare a name with an address. Names that aren't in it are checked
 * when connecting (main/connection/state/Idle.ts).
 */
export function sameCoilAs(
    a: ConnectionTarget, b: ConnectionTarget, found: Array<{desc?: string, remoteIP: string}> = [],
): string | undefined {
    const norm = (v: string | undefined) => (v || '').trim().toLowerCase();
    const udp = (t: ConnectionTarget) => t.type === UD3ConnectionType.udp_min;
    if (isSimulatorType(a.type) || isSimulatorType(b.type)) {
        // Every simulated coil is a simulator of its own
        return undefined;
    }
    if (udp(a) && udp(b)) {
        const host = (t: ConnectionTarget) => norm(t.udpOptions.useDesc ? t.udpOptions.remoteDesc : t.udpOptions.remoteIP);
        const address = (t: ConnectionTarget) => t.udpOptions.useDesc ?
            found.find((device) => device.desc === t.udpOptions.remoteDesc)?.remoteIP :
            addressFromString(t.udpOptions.remoteIP).trim();
        if (a.udpOptions.udpMinPort !== b.udpOptions.udpMinPort) {
            return undefined;
        } else if (host(a) !== '' && host(a) === host(b)) {
            return `${host(a)} port ${a.udpOptions.udpMinPort}`;
        }
        // At least one is given by its name
        return (a.udpOptions.useDesc || b.udpOptions.useDesc) && address(a) && address(a) === address(b) ?
            `${address(a)} port ${a.udpOptions.udpMinPort}` : undefined;
    } else if (!udp(a) && !udp(b)) {
        const port = (t: ConnectionTarget) => norm(t.serialOptions.serialPort);
        if (port(a) !== '' && port(a) === port(b)) {
            return `serial port ${a.serialOptions.serialPort.trim()}`;
        }
    }
    return undefined;
}
