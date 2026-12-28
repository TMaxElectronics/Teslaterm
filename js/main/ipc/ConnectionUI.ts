import {dialog} from "electron";
import * as fs from "fs";
import * as path from "path";
import {CoilID} from "../../common/constants";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {
    AvailableSerialPort,
    IPC_CONSTANTS_TO_RENDERER,
    IUDPConnectionSuggestion,
    ToastSeverity,
} from "../../common/IPCConstantsToRenderer";
import {SimState} from "../../common/SimProgram";
import {clearCoils, connectToCoils} from "../connection/connection";
import {makeSimulator, requestSimState} from "../connection/simulator/SimBuild";
import {checkSimulatorPlatform} from "../connection/simulator/WSL";
import {sendConnectionSuggestions} from "../connection/types/Suggestions";
import {mainWindow} from "../main_electron";
import {getLastSimProgram, getUIConfig, setLastSimProgram} from "../UIConfigHandler";
import {ipcs, MainIPC} from "./IPCProvider";

export class ConnectionUIIPC {
    private readonly processIPC: MainIPC;

    constructor(processIPC: MainIPC) {
        this.processIPC = processIPC;
        this.processIPC.onAsync(
            IPC_CONSTANTS_TO_MAIN.connect.connect,
            async (args) => await connectToCoils(args),
        );
        this.processIPC.on(IPC_CONSTANTS_TO_MAIN.connect.requestSuggestions, () => {
            sendConnectionSuggestions();
            this.suggestCachedCoils();
            this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.setLastSimProgram, getLastSimProgram());
        });
        this.processIPC.on(IPC_CONSTANTS_TO_MAIN.connect.checkSimPlatform, () => {
            checkSimulatorPlatform().then((usable) =>
                this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.simNeedsWSL, usable === false));
        });
        this.processIPC.onAsync(
            IPC_CONSTANTS_TO_MAIN.connect.chooseSimSource, ({requestId, current}) => this.chooseSimSource(requestId, current),
        );
        // A failure is shown from the state
        this.processIPC.on(IPC_CONSTANTS_TO_MAIN.connect.buildSim, (folder) =>
            makeSimulator({folder: folder.trim(), kind: 'folder'}).catch(() => undefined));
        this.processIPC.on(IPC_CONSTANTS_TO_MAIN.connect.requestSimState, requestSimState);
        this.processIPC.onAsync(IPC_CONSTANTS_TO_MAIN.connect.chooseSimConfigFile, (requestId) => this.chooseSimConfig(requestId));
        this.processIPC.onAsync(
            IPC_CONSTANTS_TO_MAIN.connect.chooseSimProgram, ({requestId, current}) => this.chooseSimProgram(requestId, current),
        );
        this.processIPC.on(IPC_CONSTANTS_TO_MAIN.clearCoils, clearCoils);
    }

    public suggestUDP(suggestions: IUDPConnectionSuggestion[]) {
        this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.setUDPSuggestions, suggestions);
    }

    public suggestSerial(ports: AvailableSerialPort[]) {
        this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.setSerialSuggestions, ports);
    }

    /** Coils a simulated UD3 can take the settings of (cached at their last connect) */
    public suggestCachedCoils() {
        const coils = Object.entries(getUIConfig().coilCache || {}).map(([key, entry]) => ({
            key, name: entry.coilName ?? key, savedAt: entry.savedAt, uid: entry.uid ?? '',
        }));
        this.processIPC.send(
            IPC_CONSTANTS_TO_RENDERER.connect.setCachedCoils,
            coils.map(({name, ...coil}) => ({
                ...coil,
                label: coil.uid && coils.some((c) => c.name === name && c.key !== coil.key) ?
                    `${name} [${coil.uid.slice(-6)}]` : name,
            })).sort((a, b) => a.label.localeCompare(b.label)),
        );
    }

    public sendSimState(state: SimState) {
        this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.simState, state);
    }

    private async chooseSimSource(requestId: string, current: string) {
        const result = await dialog.showOpenDialog(mainWindow, {
            defaultPath: current.trim() && fs.existsSync(current.trim()) ? current.trim() : undefined,
            properties: ['openDirectory'],
            title: 'Top folder of the UD3 repository (with the folders "common" and "simulator")',
        });
        const chosen = result.filePaths?.[0];
        if (!result.canceled && chosen) {
            this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.simSourceChosen, {path: chosen, requestId});
        }
    }

    private async chooseSimConfig(requestId: string) {
        const result = await dialog.showOpenDialog(mainWindow, {
            filters: [{extensions: ['json'], name: 'UD3 settings (Export JSON)'}, {extensions: ['*'], name: 'All files'}],
            // A new file is fine when the simulator saves into it
            properties: ['openFile', 'promptToCreate'],
            title: 'Settings file of the simulated UD3',
        });
        const path = result.filePaths?.[0];
        if (!result.canceled && path) {
            this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.simConfigFileChosen, {path, requestId});
        }
    }

    private async chooseSimProgram(requestId: string, current: string) {
        const result = await dialog.showOpenDialog(mainWindow, {
            defaultPath: simProgramFolder(current),
            properties: ['openFile'],
            title: 'Choose the UD3 simulator (ud3sim)',
        });
        const chosen = result.filePaths?.[0];
        if (!result.canceled && chosen) {
            setLastSimProgram(chosen);
            this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.simProgramChosen, {path: chosen, requestId});
            this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.setLastSimProgram, chosen);
        }
    }

    /** Opening the coils failed before any was set up: the connect screen shows why (and can try again) */
    public connectFailed(error: string) {
        this.processIPC.send(IPC_CONSTANTS_TO_RENDERER.connect.connectFailed, error);
    }

    public sendConnectionError(coil: CoilID, error: string) {
        ipcs.coilMisc(coil).openToast('Connection Error', error, ToastSeverity.error, 'connect-error');
    }
}

/** Where the file dialog for the simulator starts: the current program's folder, else (Windows) the WSL files */
function simProgramFolder(current: string): string | undefined {
    const candidates = [current.trim(), getLastSimProgram()].filter((p) => p && path.isAbsolute(p));
    for (const candidate of candidates) {
        const folder = path.dirname(candidate);
        if (fs.existsSync(folder)) {
            return folder;
        }
    }
    return process.platform === 'win32' ? '\\\\wsl.localhost\\' : undefined;
}
