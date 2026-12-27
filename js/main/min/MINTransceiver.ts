import {
    ACK_BYTE,
    get4ByteBigEndian, injectErrors,
    MIN_DEBUG, MIN_INJECT_ERRORS, MINDataBuffer,
    RESET,
    toBigEndianBytes,
    TRANSPORT_FAST_RETRANSMIT_AFTER_MS,
    TRANSPORT_MAX_BYTES_PER_SEND,
    TRANSPORT_MAX_WINDOW_SIZE,
} from "./MINConstants";
import {MINFrameBuilder} from "./MINFrameBuilder";
import {MINReceiver, ReceivedMINFrame} from "./MINReceiver";
import {SendingMinFrame, TransportFifo} from "./TransportFIFO";

export type MinAckPayloadGetter = () => number[];
export type MinByteSender = (data: number[]) => any;
export type MinHandler = (id: number, payload: number[]) => any;
// For plain (non-transport) frames; true: the frame was for this handler and is not looked at any further
export type MinPlainHandler = (id: number, payload: number[]) => boolean;

const TRANSPORT_IDLE_TIMEOUT_MS = 500;
const TRANSPORT_ACK_RETRANSMIT_TIMEOUT_MS = 25;
// While the other side is silent, the RESET is sent again this often. Over a network the first one can get lost (or
// the bridge doesn't know us yet), and a UD3 that hears nothing says nothing: one lost RESET meant silence for good.
// It is also what a UD3 that is reachable again answers to (it sends what it has waiting as soon as it hears us), so
// this is how long a reconnect waits at most once the link is back (1000 until the quick reconnect).
const TRANSPORT_IDLE_RESET_REPEAT_MS = 250;
// New frames sent per tick at most (see tick)
const MAX_NEW_FRAMES_PER_TICK = 4;
// A tick this late means Teslaterm itself did not run (its main process was blocked): what the other side sent
// meanwhile is still waiting to be read, so that time is no silence of the other side
const TRANSPORT_LATE_TICK_MS = 250;
// After a RESET was sent, frames of the old session keep arriving until the other side has read it. They are no
// reason for another RESET this soon (it was one RESET per 12 such frames: nine within 0.8 s in a black box, and
// every one that arrives resets the other side again)
const TRANSPORT_RESET_SETTLE_MS = 500;

export class MINTransceiver {
    private readonly sendBytesNow: MinByteSender;
    private readonly handler: MinHandler;
    private readonly plainHandler: MinPlainHandler | undefined;
    private readonly get_ack_payload: MinAckPayloadGetter;

    private readonly rx: MINReceiver;
    private readonly rx_space: number;
    private remote_rx_space: number;
    private readonly transport_fifo: TransportFifo;
    private now: number;
    private nextReceiveSeq: number = 0;
    private sequentialSequenceMismatchDrop: number = 0;
    // Debug counters
    private sequenceMismatchDrop: number = 0;
    private spuriousACKs: number = 0;
    private resetsReceived: number = 0;
    private transportIdleResetSent: boolean = false;
    private lastIdleResetMs: number = 0;
    private lastTickMs: number = 0;
    private lastResetSentMs: number = 0;
    // Frames (wire bytes) of the running tick(), sent at its end; undefined outside of tick()
    private sendBuffer: number[][] | undefined;
    // Sequence number of the last frame sent again by fast retransmit: once per frame, so it can't storm
    private fastRetransmittedSeq: number = -1;
    // Debug counters
    private headResends: number = 0;
    private fastRetransmits: number = 0;

    constructor(
        get_ack_payload: MinAckPayloadGetter, sendByte: MinByteSender, handler: MinHandler,
        plainHandler?: MinPlainHandler,
    ) {
        this.get_ack_payload = get_ack_payload;
        this.rx = new MINReceiver();

        this.rx_space = 512;
        this.remote_rx_space = 512;
        this.transport_fifo = new TransportFifo();

        this.sendBytesNow = sendByte;
        this.handler = handler;
        this.plainHandler = plainHandler;

        this.now = Date.now();
    }

    /**
     * Sends a plain (non-transport) frame right away: no sequence number, no acknowledgement, never sent again, and
     * nothing of the transport (window, timers) is touched.
     */
    public sendPlainFrame(min_id: number, payload: number[] | Buffer) {
        this.sendBytesNow(new MINFrameBuilder(min_id & 0x3f, 0, Array.from(payload)).getBytes());
    }

    public enqueueFrame(min_id: number, payload: number[] | Buffer) {
        return this.transport_fifo.enqueueFrame(min_id, payload);
    }

    /** Drop local transport state without sending a RESET to the other side. */
    public resetSession() {
        this.resetTransport(false);
    }

    /**
     * Starts the transport again on both sides: frames still waiting are rejected (their senders may send them
     * again) and the other side is told to reset. For a device that was silent and now answers: a frame that was
     * sent into the silence is never sent again by itself.
     */
    public restartSession() {
        this.transportIdleResetSent = false;
        this.transport_fifo.last_received_anything_ms = Date.now();
        this.resetTransport(true);
    }

    public get_relative_fifo_size() {
        return this.transport_fifo.frames.length / TRANSPORT_MAX_WINDOW_SIZE;
    }

    public onReceived(buf: MINDataBuffer) {
        if (MIN_INJECT_ERRORS) {
            injectErrors(buf);
        }
        for (const byte of buf) {
            const frame = this.rx.receiveByte(byte);
            if (frame) {
                this.valid_frame_received(frame);
            }
        }
    }

    public tick() {
        this.sendBuffer = [];
        this.now = Date.now();
        const sinceLastTick = this.lastTickMs > 0 ? this.now - this.lastTickMs : 0;
        this.lastTickMs = this.now;
        if (sinceLastTick > TRANSPORT_LATE_TICK_MS) {
            // We were not running: don't count that time as silence
            const fifo = this.transport_fifo;
            fifo.last_received_anything_ms = Math.min(this.now, fifo.last_received_anything_ms + sinceLastTick);
            if (fifo.last_received_frame_ms > 0) {
                fifo.last_received_frame_ms = Math.min(this.now, fifo.last_received_frame_ms + sinceLastTick);
            }
        }

        const sinceAnyReceive = this.now - this.transport_fifo.last_received_anything_ms;
        const sinceFrameReceive = this.now - this.transport_fifo.last_received_frame_ms;
        const remote_connected = sinceAnyReceive < TRANSPORT_IDLE_TIMEOUT_MS;
        const remote_active = sinceFrameReceive < TRANSPORT_IDLE_TIMEOUT_MS;

        if (!remote_connected) {
            // Match the C implementation: send one idle RESET, not one per tick.
            // Do not return here: resetTransport() queues the RESET in sendBuffer.
            if (!this.transportIdleResetSent) {
                this.transportIdleResetSent = true;
                this.lastIdleResetMs = this.now;
                this.resetTransport(true);
            } else if (this.now - this.lastIdleResetMs >= TRANSPORT_IDLE_RESET_REPEAT_MS) {
                // Only the RESET frame again: our side is reset already, and frames queued since then must stay
                // queued for when the other side answers
                this.lastIdleResetMs = this.now;
                this.send_reset();
                // The first frame waiting goes with it: it was sent once, maybe into a dead link, and frames are only
                // sent again while the other side is heard. A UD3 that has nothing to say (one that restarted) does
                // not answer a RESET, only a frame, so without this it stayed silent for good.
                const head = this.transport_fifo.getSentHead();
                if (head) {
                    head.last_send = this.now;
                    this.sendFrame(head.min_id | 0x80, head.seq, head.payload);
                }
            }
        } else {
            this.transportIdleResetSent = false;
        }

        let rxSpaceLeft = this.remote_rx_space;
        if (remote_connected) {
            // The frame the other side waits for, if it got lost: sent again first, also in ticks that send new
            // frames, so those are in sequence behind it. Frames behind a lost one are not sent again before it is
            // acknowledged: the other side drops them anyway (it takes frames only in sequence order).
            const head = this.transport_fifo.getHeadFrameToResend(rxSpaceLeft);
            if (head) {
                if (MIN_DEBUG) {
                    console.log("tx head again seq=" + head.seq);
                }
                if (this.resendFrame(head)) {
                    ++this.headResends;
                    rxSpaceLeft -= MINFrameBuilder.getPacketSize(head.payload.length);
                } else {
                    this.resetTransport(true);
                }
            }
        }

        // This sends up to MAX_NEW_FRAMES_PER_TICK new frames (as far as the other side has room). One frame per tick
        // was the bottleneck: the tick runs about every 15 ms on Windows (timer resolution), so about 64 frames per
        // second, and SID playback alone needs about 50 (one batch per tick). Every fader command or terminal line on
        // top made the window fill up and the SID player skip.
        for (let sentNew = 0; sentNew < MAX_NEW_FRAMES_PER_TICK; ++sentNew) {
            const frame = this.transport_fifo.nextSequentialFrame(rxSpaceLeft);
            if (!frame) {
                break;
            }
            if (MIN_DEBUG) {
                console.log("tx frame seq=" + frame.seq);
            }
            this.sendFrame(frame.min_id | 0x80, frame.seq, frame.payload);
            rxSpaceLeft -= MINFrameBuilder.getPacketSize(frame.payload.length);
        }

        // Periodically transmit the ACK with the rn value, unless the line has gone idle
        const sinceLastSentAck = this.now - this.transport_fifo.last_sent_ack_time_ms;
        if (sinceLastSentAck > TRANSPORT_ACK_RETRANSMIT_TIMEOUT_MS && remote_active) {
            this.sendACK();
        }
        this.flushSendBuffer();
    }

    private valid_frame_received(frame: ReceivedMINFrame) {
        // Plain frames that aren't from the UD3's transport (Fibernet's terminal) say nothing about the UD3: they
        // must not count as "the other end is active" below, or a silent UD3 would look alive
        if (!(frame.id_control & 0x80) && this.plainHandler?.(frame.id_control & 0x3f, frame.payload)) {
            return;
        }
        // When we receive anything we know the other end is still active and won't shut down. The time of the
        // reception, not of the last tick: after Teslaterm was blocked for a while the last tick is long ago, and
        // the next tick took frames read just before it for old ones and reset a working session
        this.transport_fifo.last_received_anything_ms = Date.now();
        this.transportIdleResetSent = false;

        switch (frame.id_control) {
            case ACK_BYTE:
                this.handleACKFrame(frame);
                break;
            case RESET:
                // If we get a RESET demand then we reset the transport protocol (empty the FIFO, reset the
                // sequence numbers, etc.)
                // We don't send anything, we just do it. The other end can send frames to see if this end is
                // alive (pings, etc.) or just wait to get application frames.
                this.resetsReceived++;
                this.resetTransport(false);
                console.log("remote min reset");
                break;
            default:
                if (frame.id_control & 0x80) {
                    this.handleApplicationFrame(frame);
                } else {
                    // Not a transport frame
                    this.handler(frame.id_control & 0x3f, frame.payload);
                }
                break;
        }
    }

    private handleACKFrame(frame: ReceivedMINFrame) {
        // ACK payload: acknowledgement sequence, remote RX space, optional time.
        // A short frame must not be allowed to mutate the transport window.
        if (frame.payload.length < 8) {
            if (MIN_DEBUG) {
                console.log("Dropping short ACK len=" + frame.payload.length);
            }
            return;
        }

        const seq = frame.seq >>> 0;
        const sn_min = this.transport_fifo.sn_min >>> 0;
        const sn_max = this.transport_fifo.sn_max >>> 0;
        const ack_rn = get4ByteBigEndian(frame.payload, 0) >>> 0;

        if (seq < sn_min) {
            // Stale ACK from an old session.
            this.spuriousACKs++;
            return;
        }

        // If we get an ACK then we remove all the acknowledged frames with seq < rn.
        // The payload byte specifies the number of NACKed frames: how many we want
        // retransmitted because they have gone missing. Clamp it just like the C
        // implementation does.
        const num_acked = seq - sn_min;
        let num_nacked = (ack_rn >= seq) ? (ack_rn - seq) : 0;
        const num_in_window = sn_max - sn_min;

        this.remote_rx_space = get4ByteBigEndian(frame.payload, 4) >>> 0;

        if (num_nacked > num_in_window) {
            num_nacked = num_in_window;
        }

        if (num_acked <= num_in_window) {
            // Now pop off all the frames up to (but not including) rn
            // The ACK contains Rn; all frames before Rn are ACKed and can be removed from the window
            if (MIN_DEBUG && (num_acked !== 0)) {
                console.log(`Received ACK seq=${seq}, num_acked=${num_acked}, num_nacked=${num_nacked}`);
            }
            const lastAcked = this.transport_fifo.markAckedUpTo(seq);
            // Now retransmit the number of frames that were requested
            for (let i = 0; i < num_nacked; i++) {
                const nextFrame = this.transport_fifo.frames[i];
                if (!nextFrame || !nextFrame.canSend(this.remote_rx_space)) {
                    break;
                }
                nextFrame.last_send = this.now;
                this.sendFrame(nextFrame.min_id | 0x80, nextFrame.seq, nextFrame.payload);
            }
            if (num_nacked === 0) {
                // The UD3 never asks for frames again (it sends no NACKs): find lost frames from the ACKs
                this.fastRetransmit(lastAcked);
            }
        } else {
            if (MIN_DEBUG) {
                console.log("Received spurious ACK seq=" + seq);
            }
            this.spuriousACKs++;
        }
    }

    private handleApplicationFrame(frame: ReceivedMINFrame) {
        const seq = frame.seq;
        // Reset the activity time (an idle connection will be stalled)
        this.transport_fifo.last_received_frame_ms = Date.now();

        if (seq === this.nextReceiveSeq) {
            // Accept this frame as matching the sequence number we were looking for
            // Now looking for the next one in the sequence
            this.nextReceiveSeq++;
            this.sequentialSequenceMismatchDrop = 0;
            if (MIN_DEBUG) {
                console.log(`Incoming app frame seq=${frame.seq}, id=${frame.id_control & 0x3f}, payload len=${frame.payload.length}`);
                console.log(`send ACK: seq=${this.nextReceiveSeq}`);
            }
            // Always send an ACK back for the frame we received
            // ACKs are short (should be about 9 microseconds to send on the wire) and
            // this will cut the latency down.
            // We also periodically send an ACK in case the ACK was lost, and in any case
            // frames are re-sent.
            this.sendACK();

            // Now ready to pass this up to the application handlers
            this.handler(frame.id_control & 0x3f, frame.payload);
            // Pass frame up to application handler to deal with
        } else {
            // Discard this frame because we aren't looking for it: it's either a dupe because it was
            // retransmitted when our ACK didn't get through in time, or else it's further on in the
            // sequence and others got dropped.
            this.sequenceMismatchDrop++;
            if (MIN_DEBUG) { console.log(`Mismatch seq=${seq}rn=${this.nextReceiveSeq}`); }

            // check if we are lagging behind for some reason, but give the UD3 a few chances to re-transmit
            // other frames
            if (seq > this.nextReceiveSeq && Date.now() - this.lastResetSentMs >= TRANSPORT_RESET_SETTLE_MS) {
                if (MIN_DEBUG) {
                    console.log(`UD3 left us behind... didn't ack but got new package (${this.sequentialSequenceMismatchDrop})`);
                }
                if (this.sequentialSequenceMismatchDrop > 10) {
                    this.sequentialSequenceMismatchDrop = 0;
                    this.resetTransport(true);
                    console.log("min fifo reset! (too many sequential mismatches)");
                } else {
                    this.sequentialSequenceMismatchDrop++;
                }
            }
        }
    }

    /**
     * Sends the oldest unacknowledged frame again right away (not after TRANSPORT_FRAME_RETRANSMIT_TIMEOUT_MS) if this
     * ACK shows that it was lost:
     * - The ACK acknowledged frames, and the next frame was last sent before the last acknowledged one was: the other
     *   side got it out of sequence order and dropped it.
     * - The ACK acknowledged nothing although this frame and one after it went out more than
     *   TRANSPORT_FAST_RETRANSMIT_AFTER_MS ago (much longer than the round trip).
     * At most once per frame: if the fast retransmit is lost too, the timeout in tick() takes over.
     */
    private fastRetransmit(lastAcked: SendingMinFrame | undefined) {
        const head = this.transport_fifo.getSentHead();
        if (!head || head.seq === this.fastRetransmittedSeq || !head.canSend(this.remote_rx_space)) {
            return;
        }
        const now = Date.now();
        let lost: boolean;
        if (lastAcked) {
            lost = head.last_send < lastAcked.last_send;
        } else {
            const before = now - TRANSPORT_FAST_RETRANSMIT_AFTER_MS;
            lost = head.last_send <= before && this.transport_fifo.hasLaterFrameSentBefore(before);
        }
        if (!lost) {
            return;
        }
        this.fastRetransmittedSeq = head.seq;
        if (MIN_DEBUG) {
            console.log("fast retransmit seq=" + head.seq);
        }
        if (this.resendFrame(head)) {
            ++this.fastRetransmits;
        } else {
            this.resetTransport(true);
        }
    }

    /** Sends a frame again; false if it was sent again too often (the caller resets the transport) */
    private resendFrame(frame: SendingMinFrame): boolean {
        if (!this.transport_fifo.pollResend(frame)) {
            return false;
        }
        this.sendFrame(frame.min_id | 0x80, frame.seq, frame.payload);
        return true;
    }

    /** Sends the frames of this tick, in as few sends as possible of at most TRANSPORT_MAX_BYTES_PER_SEND bytes */
    private flushSendBuffer() {
        const frames = this.sendBuffer;
        this.sendBuffer = undefined;
        let chunk: number[] = [];
        for (const frame of frames) {
            if (chunk.length > 0 && chunk.length + frame.length > TRANSPORT_MAX_BYTES_PER_SEND) {
                this.sendBytesNow(chunk);
                chunk = [];
            }
            chunk.push(...frame);
        }
        if (chunk.length > 0) {
            this.sendBytesNow(chunk);
        }
    }

    private send_reset() {
        if (MIN_DEBUG) { console.log("send RESET"); }
        this.lastResetSentMs = Date.now();
        this.sendFrame(RESET, 0, []);
    }

    private sendACK() {
        // In the embedded end we don't reassemble out-of-order frames and so never ask for retransmits. Payload is
        // always the same as the sequence number.
        let sq = [
            ...toBigEndianBytes(this.nextReceiveSeq),
            ...toBigEndianBytes(this.rx_space),
        ];
        sq = sq.concat(this.get_ack_payload());
        this.sendFrame(ACK_BYTE, this.nextReceiveSeq, sq);
        this.transport_fifo.last_sent_ack_time_ms = Date.now();
    }


    private resetTransport(inform_other_side: boolean) {
        // Throw our frames away first; send_reset() appends to sendBuffer and
        // must not be cleared afterwards.
        this.transport_fifo.reset();
        this.nextReceiveSeq = 0;
        this.fastRetransmittedSeq = -1;
        // sendBuffer only exists while tick() runs: then drop the frames queued so far in this tick. Outside of tick()
        // (e.g. a reset due to sequence mismatches while receiving) it must stay undefined, so that the RESET below is
        // sent immediately. Creating a buffer here would hide the RESET until the next tick(), which discards it.
        if (this.sendBuffer) {
            this.sendBuffer = [];
        }

        if (inform_other_side) {
            // Tell the other end we have gone away
            this.send_reset();
        }
    }

    private sendFrame(id_control: number, seq: number, payload: number[]) {
        const data = new MINFrameBuilder(id_control, seq, payload).getBytes();
        if (this.sendBuffer) {
            this.sendBuffer.push(data);
        } else {
            this.sendBytesNow(data);
        }
    }
}
