import {ConnectionStatus} from "../../../common/IPCConstantsToRenderer";
import {ipcs} from "../../ipc/IPCProvider";
import {checkConnectStep, connectDone, connectStep} from "../ConnectSteps";
import {isMulticoil, resumeConf, startConf} from "../connection";
import * as telemetry from "../telemetry";
import {TerminalHandle, UD3Connection} from "../types/UD3Connection";
import {Connected, getResponseTime} from "./Connected";
import {IConnectionState} from "./IConnectionState";
import {Idle} from "./Idle";

enum State {
    waiting_for_ud_connection,
    connecting,
    initializing,
    connected,
    failed,
}

// Quick reconnect: the UD3 says it is still in its session; its terminal must then deliver data within this time
// without being opened again (the telemetry it kept sending), or everything is set up again as for a new connection
const RESUME_DATA_MS = 700;

export class Connecting implements IConnectionState {
    private readonly connection: UD3Connection;
    private state: State = State.waiting_for_ud_connection;
    private readonly stateOnFailure: IConnectionState;
    private doneInitializingAt: number;
    private readonly idleState: Idle;
    // Set for an attempt to reconnect (Reconnecting): it gets what went wrong instead of an error note per attempt
    private readonly reconnectProblem: ((problem: string) => void) | undefined;
    private readonly startedAt = Date.now();
    private aborted = false;

    public constructor(
        connection: UD3Connection, onFailure: IConnectionState, idleState: Idle,
        reconnectProblem?: (problem: string) => void,
    ) {
        this.stateOnFailure = onFailure;
        this.connection = connection;
        this.idleState = idleState;
        this.reconnectProblem = reconnectProblem;
        this.connect().catch((error) => {
            connectDone(connection.getCoil());
            const text = this.removeErrorPrefixes(error + '');
            if (this.aborted) {
                // Ended by the user: nothing to report
            } else if (this.reconnectProblem) {
                this.reconnectProblem(text);
            } else {
                ipcs.connectionUI.sendConnectionError(connection.getCoil(), text);
            }
            console.log("While connecting: ", error);
            connection.releaseResources();
            this.state = State.failed;
        });
    }

    public getActiveConnection(): UD3Connection | undefined {
        if (this.state === State.initializing || this.state === State.connected) {
            return this.connection;
        } else {
            return undefined;
        }
    }

    public getConnectionStatus(): ConnectionStatus {
        return this.reconnectProblem ? ConnectionStatus.RECONNECTING : ConnectionStatus.CONNECTING;
    }

    public async disconnectFromCoil(): Promise<Idle> {
        this.aborted = true;
        connectDone(this.connection.getCoil());
        this.connection.releaseResources();
        return this.idleState;
    }

    public tickFast(): IConnectionState {
        switch (this.state) {
            case State.waiting_for_ud_connection:
                return this;
            case State.connecting:
            case State.initializing:
                this.connection.tick();
                return this;
            case State.connected:
                return new Connected(this.connection, this.idleState);
            case State.failed:
                return this.stateOnFailure;
            default:
                throw new Error("Unexpected state: " + this.state);
        }
    }

    public tickSlow() {
        // Reconnecting waits for the UD3 as long as it takes: no "still waiting" warning
        if (!this.reconnectProblem) {
            checkConnectStep(this.connection.getCoil());
        }
    }

    private async connect() {
        const coil = this.connection.getCoil();
        this.state = State.connecting;
        connectStep(coil, 'open');
        ipcs.sliders(coil).prepareConnect(isMulticoil());
        await this.connection.startTerminal(
            TerminalHandle.automatic,
            (data) => telemetry.receive_main(
                coil,
                data,
                // After connecting the UD3 will send one alarm per 100 ms, generally less than 20 total. We
                // do not want to show toasts for these alarms that happened before TT connected, so
                // consider these 2000 ms as "initializing"
                this.state === State.initializing || (Date.now() - this.doneInitializingAt) < 2000,
                true,
            ),
        );
        await this.connection.connect();
        this.state = State.initializing;
        if (this.connection.sessionResumed() && await this.terminalDelivers()) {
            // The UD3 kept running and kept its session: only what may have changed here meanwhile is sent
            await resumeConf(coil);
        } else {
            if (this.connection.sessionResumed()) {
                console.log(`Coil ${coil}: no data on the terminal after the quick reconnect, setting up again`);
                await this.connection.reopenSession();
            }
            await startConf(coil);
            connectStep(coil, 'manualTerminal');
            await ipcs.terminal(coil).setupManualTerminal();
        }
        connectDone(coil);
        this.doneInitializingAt = Date.now();
        this.state = State.connected;
    }

    /** Whether the UD3's terminal sent anything since this attempt started (it only does while it is still open) */
    private async terminalDelivers(): Promise<boolean> {
        const coil = this.connection.getCoil();
        const until = Date.now() + RESUME_DATA_MS;
        while (getResponseTime(coil) <= this.startedAt) {
            if (Date.now() > until || this.aborted) {
                return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return true;
    }

    private removeErrorPrefixes(withError: string): string {
        const prefix = "Error:";
        while (withError.startsWith(prefix)) {
            withError = withError.substring(prefix.length).trim();
        }
        return withError;
    }
}
