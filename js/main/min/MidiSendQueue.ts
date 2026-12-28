// The UD3 puts every MIDI message into a queue of 64 (N_QUEUE_MIDI); one that doesn't fit is lost ("COM: MIDI buffer
// overrun"). At most half of it is sent at once, and the next messages follow at the rate below.
const MAX_BURST = 32;
const MESSAGES_PER_MS = 1.6;
// Messages sent but not acknowledged yet: frames lost on the way arrive all together when they are sent again
const MAX_UNACKNOWLEDGED = 48;
// Right after the UD3 was switched to MIDI (from TR, SID or off) its MIDI task may still sleep (200 ms) and take nothing
// from the queue: until then only this many messages in total
const MAX_WHILE_WAKING = 48;
const WAKE_MS = 220;

const NOTE_OFF = 0x80;
const NOTE_ON = 0x90;
const CONTROLLER = 0xb0;
const PROGRAM_CHANGE = 0xc0;
const PITCH_BEND = 0xe0;
// All sound off and all notes off: the UD3 silences everything and resets the controllers of all channels
const PANIC_CCS = [120, 123];

/** Controllers whose value alone counts. Not data entry, pedals and RPN / NRPN (their order counts), channel modes */
function isPlainController(cc: number) {
    return cc !== 6 && cc !== 38 && !(cc >= 64 && cc <= 69) && !(cc >= 96 && cc <= 101) && cc < 120;
}

/** What a message sets on its channel, undefined if it isn't a value that the next one of its kind replaces */
function stateKey(message: Buffer): string | undefined {
    const status = message[0];
    switch (status & 0xf0) {
        case CONTROLLER:
            return isPlainController(message[1]) ? `${status}:${message[1]}` : undefined;
        case PROGRAM_CHANGE:
        case PITCH_BEND:
            return `${status}`;
    }
    return undefined;
}

/** The MIDI messages waiting for a coil, handed out no faster than the UD3's MIDI queue can take them */
export class MidiSendQueue {
    private waiting: Buffer[] = [];
    private allowance = MAX_BURST;
    private lastRefill = 0;
    private unacknowledged = 0;
    private wakesAt = 0;
    private sentWhileWaking = 0;

    public push(message: Buffer) {
        const kind = message[0] & 0xf0;
        if (kind === CONTROLLER && PANIC_CCS.includes(message[1])) {
            // Silence at once: what still waits would be reset by it anyway, only the programs stay
            this.waiting = [message, ...this.waiting.filter((m) => (m[0] & 0xf0) === PROGRAM_CHANGE)];
            return;
        }
        const key = stateKey(message);
        if (key !== undefined) {
            // An older value that no note of the channel used is not sent
            for (let i = this.waiting.length - 1; i >= 0; --i) {
                const other = this.waiting[i];
                const otherKind = other[0] & 0xf0;
                if ((otherKind === NOTE_ON || otherKind === NOTE_OFF) && (other[0] & 0x0f) === (message[0] & 0x0f)) {
                    break;
                }
                if (stateKey(other) === key) {
                    this.waiting.splice(i, 1);
                    break;
                }
            }
        }
        this.waiting.push(message);
    }

    /** The messages that may be sent now, in order, as one frame; undefined if there are none */
    public take(maxBytes: number, now: number): {frame: Buffer, count: number} | undefined {
        const elapsed = Math.max(0, now - this.lastRefill);
        this.lastRefill = now;
        this.allowance = Math.min(MAX_BURST, this.allowance + elapsed * MESSAGES_PER_MS);
        const waking = now < this.wakesAt;
        const room = Math.min(
            this.allowance,
            MAX_UNACKNOWLEDGED - this.unacknowledged,
            waking ? MAX_WHILE_WAKING - this.sentWhileWaking : Infinity,
        );
        const parts: Buffer[] = [];
        let size = 0;
        while (this.waiting.length > 0) {
            const next = this.waiting[0];
            if (next.length > maxBytes) {
                // SysEx the UD3 couldn't take: it must not block the music behind it
                this.waiting.shift();
                continue;
            }
            const urgent = parts.length === 0 && (next[0] & 0xf0) === CONTROLLER && PANIC_CCS.includes(next[1]);
            if (size + next.length > maxBytes || (parts.length + 1 > room && !urgent)) {
                break;
            }
            size += next.length;
            parts.push(this.waiting.shift());
        }
        if (parts.length === 0) {
            return undefined;
        }
        this.allowance -= parts.length;
        this.unacknowledged += parts.length;
        if (waking) {
            this.sentWhileWaking += parts.length;
        }
        return {count: parts.length, frame: Buffer.concat(parts)};
    }

    /** Messages from take() arrived at the UD3, or were given up */
    public settled(count: number) {
        this.unacknowledged = Math.max(0, this.unacknowledged - count);
    }

    /** The UD3 is being told to play MIDI after something else */
    public switchStarted() {
        this.wakesAt = Infinity;
        this.sentWhileWaking = 0;
    }

    public switchDone(now: number) {
        this.wakesAt = now + WAKE_MS;
    }
}
