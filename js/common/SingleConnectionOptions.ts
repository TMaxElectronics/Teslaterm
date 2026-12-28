import {UD3ConnectionType} from "./constants";
import {AdvancedOptions} from "./Options";

export interface SerialConnectionOptions {
    baudrate: number;
    serialPort: string;
    autoVendorID: string;
    autoProductID: string;
    autoconnect: boolean;
}

export interface UDPConnectionOptions {
    remoteIP: string;
    remoteDesc: string;
    useDesc: boolean;
    udpMinPort: number;
}

/**
 * Where a simulated UD3 gets its settings (EEPROM) from. Older Teslaterm versions only know default (an empty EEPROM for
 * them), cached and file, and treat the others like default.
 */
export type SimConfigSource = 'default' | 'small' | 'cached' | 'file' | 'empty';

export interface SimConnectionOptions {
    // default: the firmware's default settings, saved in the EEPROM; small: the demo settings of a small coil (both
    // assets/sim-presets); cached: the settings Teslaterm cached at the last connect of a real coil (read
    // only; default if there are none any more); file: a settings file (Export JSON of the UD3 settings); empty: an empty
    // EEPROM like a new UD3 (reports an EEPROM fault)
    configSource: SimConfigSource;
    // The name the coil's settings were cached under, and its UD3 ID ('': it has no unique one)
    cachedCoil: string;
    cachedCoilID: string;
    configFile: string;
    // Settings file only: "Save to EEPROM" on the simulated UD3 writes into the file
    writeBack: boolean;
    // The simulator: true: the program below ("Custom executable"); false: one Teslaterm gets or builds, see simSource.
    // Targets saved before this existed have a program and count as true (ConnectionConfig.fixTarget)
    ownProgram: boolean;
    // Unless ownProgram: a UD3 firmware release, or built from a UD3 source folder (main/connection/simulator/
    // SimBuild.ts). Older Teslaterm versions ignore the next three and use the one simulator they have
    simSource: 'release' | 'folder';
    // The release's version (without "v"); '' = the newest one that has a simulator
    release: string;
    // The top folder of the UD3 source
    sourceFolder: string;
    // The simulator program (ud3sim) if ownProgram. On Windows a path in WSL, see common/SimProgram.ts
    program: string;
    // Windows, for a program given as a Linux path: the WSL distribution ('' = the default one). Not shown any more:
    // a program chosen in the file dialog names its distribution (\\wsl.localhost\<distribution>\...)
    wslDistro: string;
}

export type UD3ConnectionOptions = {
    connectionType: UD3ConnectionType.serial_min | UD3ConnectionType.serial_plain;
    options: SerialConnectionOptions;
} | {
    connectionType: UD3ConnectionType.udp_min;
    options: UDPConnectionOptions;
} | {
    connectionType: UD3ConnectionType.sim_min | UD3ConnectionType.sim_fibernet;
    options: SimConnectionOptions;
};

export type SingleConnectionOptions = UD3ConnectionOptions & { advanced: AdvancedOptions };

export interface MultiConnectionOptions {
    ud3Options: UD3ConnectionOptions[];
    advanced: AdvancedOptions;
}
