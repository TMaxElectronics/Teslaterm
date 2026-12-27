import {ConnectionStatus, ToastSeverity} from "../../../common/IPCConstantsToRenderer";
import {ipcs} from "../../ipc/IPCProvider";
import {UD3Connection} from "../types/UD3Connection";
import {Connecting} from "./Connecting";
import {IConnectionState} from "./IConnectionState";
import {Idle} from "./Idle";

// After an attempt that failed (e.g. the port can't be opened), the next one starts this much later
const RETRY_MS = 1000;
// The first attempt starts this long after the old connection let go (a serial port takes a moment to close)
const FIRST_ATTEMPT_MS = 100;

/**
 * The connection was lost: connecting is tried again until the coil is back or the user ends it (Abort in the coil
 * tab). There is no limit on the attempts. The first one starts as soon as the old connection is closed. An attempt
 * to a UD3 that is silent doesn't fail, it waits for it (see Connecting); attempts that fail are repeated once a
 * second, and what went wrong is said once, not per attempt. The coil's status reads "Reconnecting" all the while.
 */
export class Reconnecting implements IConnectionState {
    private readonly connectionToReestablish: UD3Connection;
    private readonly idleState: Idle;
    private released = false;
    private attemptRunning = false;
    private nextAttemptAt = 0;
    private lastProblem: string | undefined;

    /** released: resolves when the lost connection has let go of its port or socket */
    public constructor(connection: UD3Connection, idleState: Idle, released: Promise<unknown> = Promise.resolve()) {
        this.connectionToReestablish = connection;
        this.idleState = idleState;
        const done = () => {
            this.released = true;
            this.nextAttemptAt = Date.now() + FIRST_ATTEMPT_MS;
        };
        released.then(done, done);
    }

    public getActiveConnection(): UD3Connection | undefined {
        return undefined;
    }

    public getConnectionStatus(): ConnectionStatus {
        return ConnectionStatus.RECONNECTING;
    }

    public async disconnectFromCoil(): Promise<Idle> {
        return this.idleState;
    }

    public tickFast(): IConnectionState {
        const now = Date.now();
        if (this.attemptRunning) {
            // Back here: the attempt failed
            this.attemptRunning = false;
            this.nextAttemptAt = now + RETRY_MS;
        }
        if (!this.released || now < this.nextAttemptAt) {
            return this;
        }
        this.attemptRunning = true;
        return new Connecting(
            this.connectionToReestablish, this, this.idleState, (problem) => this.attemptFailed(problem),
        );
    }

    public tickSlow() {
    }

    /** One note per problem, not one per attempt */
    private attemptFailed(problem: string) {
        if (problem !== this.lastProblem) {
            this.lastProblem = problem;
            ipcs.coilMisc(this.connectionToReestablish.getCoil()).openToast(
                'Reconnecting', `Still trying to reconnect: ${problem}`, ToastSeverity.warning, 'reconnect-problem',
            );
        }
    }
}
