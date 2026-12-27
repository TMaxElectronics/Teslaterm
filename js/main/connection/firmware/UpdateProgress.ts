/*
 * One progress bar over the steps of a firmware update through Fibernet, divided by time: the bar shows the time that
 * has passed over the time the whole update is expected to take. The expectation is corrected while a step runs:
 * - A step that reports how far it is (upload, reading the file back, Fibernet writing the UD3 with newer firmware)
 *   is measured: what is left of it takes as long as what is done did.
 * - A step that reports nothing (Fibernet writing the UD3 with older firmware, Fibernet installing its own firmware,
 *   restarts) goes by the clock against its usual duration. When it takes longer than usual the bar keeps creeping
 *   but never fills: the step is only over when the device says so.
 * The bar never goes back.
 *
 * Where the usual durations come from:
 * - Upload: not measured on hardware; 60 KB/s is an assumption (Fibernet takes one TCP segment at a time and writes
 *   it to its SD card). It is replaced by the measured speed as soon as the upload reports.
 * - Reading back: about 10 KB/s with Fibernet firmware before its TCP send window (one segment of 1160 bytes per
 *   delayed acknowledgement of the PC, FTP.c/FreeRTOSIPConfig.h there). Newer firmware is much faster, which shows
 *   after the first few percent: the bar takes a step forward then, once per Teslaterm run (the speeds a Fibernet
 *   managed are remembered until Teslaterm is closed).
 * - Checksum by Fibernet (XCRC, newer firmware, replaces reading back): Fibernet reads the file from its SD card and
 *   answers once. Not measured on hardware; 150 KB/s is an assumption, replaced by what the Fibernet managed.
 * - Fibernet writing the UD3: 3.5 s to get into the UD3's bootloader, then about 42 ms per flash row. From three
 *   updates in the user's black box recordings (2026-12-26/27): 22 to 29 s from closing the UD3's connection to the
 *   end of the flash, for an image of about 520 rows.
 * - Fibernet installing its own firmware: 28.5 to 38.5 s and 18.5 to 28.5 s from the restart to the first answer in
 *   the same recordings (the retries were 10 s apart then), so 30 s.
 */

export const UPLOAD_BYTES_PER_S = 60_000;
export const READ_BACK_BYTES_PER_S = 10_000;
export const CRC_BYTES_PER_S = 150_000;
export const FLASH_ENTER_MS = 3_500;
export const FLASH_ROW_MS = 42;
export const FIBERNET_INSTALL_MS = 30_000;
export const UD3_RESTART_MS = 6_000;

// A measured step counts once this much of it is done, and has run for this long
const MEASURED_FROM = 0.03;
const MEASURED_AFTER_MS = 400;
// A step by the clock that is overdue: what is still expected, as a share of the time it has taken so far
const OVERDUE_SHARE = 0.08;
const OVERDUE_MIN_MS = 1_500;
const FULL = 0.99;

export interface ProgressStep {
    id: string;
    expectedMs: number;
}

// What this Fibernet managed last time (bytes per second), while Teslaterm runs: the second update of a coil (UD3,
// then Fibernet) and every later one start with the real speeds instead of the assumptions
const measuredSpeeds = new Map<string, number>();

export function rememberSpeed(host: string, what: 'upload' | 'crc' | 'check', bytes: number, ms: number) {
    if (bytes > 20_000 && ms > 200) {
        measuredSpeeds.set(`${what} ${host}`, bytes / ms * 1000);
    }
}

export function uploadMs(bytes: number, host?: string) {
    return 1000 + bytes / (measuredSpeeds.get(`upload ${host}`) ?? UPLOAD_BYTES_PER_S) * 1000;
}

export function readBackMs(bytes: number, host?: string) {
    return 500 + bytes / (measuredSpeeds.get(`check ${host}`) ?? READ_BACK_BYTES_PER_S) * 1000;
}

/** The check of a stored file: Fibernet's own checksum (byChecksum), or reading the file back */
export function checkMs(bytes: number, host: string | undefined, byChecksum: boolean) {
    return byChecksum ? 500 + bytes / (measuredSpeeds.get(`crc ${host}`) ?? CRC_BYTES_PER_S) * 1000 :
        readBackMs(bytes, host);
}

export function flashMs(rows: number) {
    return FLASH_ENTER_MS + rows * FLASH_ROW_MS;
}

export class UpdateProgress {
    private readonly start: number;
    private current = -1;
    private stepStart = 0;
    private fraction: number | undefined;
    // When the step first reported, and what it reported then: the speed is measured from there (a step may spend
    // its first moments on something else, e.g. opening the data connection)
    private firstReport: { at: number, fraction: number } | undefined;
    private shown = 0;

    constructor(private readonly steps: ProgressStep[], private readonly now: () => number = Date.now) {
        this.start = now();
    }

    /** The step with this id starts now (steps before it are over, whatever they reported) */
    public begin(id: string, expectedMs?: number) {
        const index = this.steps.findIndex((step) => step.id === id);
        if (index < 0) {
            return;
        }
        if (expectedMs !== undefined) {
            this.steps[index].expectedMs = expectedMs;
        }
        // Remember what was shown: starting over (a second upload attempt) doesn't move the bar back
        this.value();
        this.current = index;
        this.stepStart = this.now();
        this.fraction = undefined;
        this.firstReport = undefined;
    }

    /** How far the running step is (0..1), undefined if it can't tell: it goes by the clock then */
    public report(fraction: number | undefined) {
        if (fraction === undefined) {
            this.fraction = undefined;
            this.firstReport = undefined;
            return;
        }
        fraction = Math.max(0, Math.min(1, fraction));
        if (!this.firstReport || fraction < this.firstReport.fraction) {
            this.firstReport = {at: this.now(), fraction};
        }
        this.fraction = fraction;
    }

    /** What the running step reported last */
    public stepFraction() {
        return this.fraction;
    }

    public stepSeconds() {
        return Math.round((this.now() - this.stepStart) / 1000);
    }

    /** The bar, 0..1. Never full: the caller ends the update */
    public value(): number {
        if (this.current < 0) {
            return this.shown;
        }
        const now = this.now();
        const elapsed = now - this.start;
        let left = this.leftOfCurrent(now);
        for (let index = this.current + 1; index < this.steps.length; ++index) {
            left += this.steps[index].expectedMs;
        }
        const value = elapsed + left > 0 ? elapsed / (elapsed + left) : 0;
        this.shown = Math.max(this.shown, Math.min(FULL, value));
        return this.shown;
    }

    private leftOfCurrent(now: number) {
        const expected = this.steps[this.current].expectedMs;
        const running = now - this.stepStart;
        if (this.fraction === undefined) {
            // By the clock; overdue: a little more, always
            return Math.max(expected - running, OVERDUE_MIN_MS, running * OVERDUE_SHARE);
        }
        const first = this.firstReport!;
        const measuredFor = now - first.at;
        const measured = this.fraction - first.fraction;
        if (measured >= MEASURED_FROM && measuredFor >= MEASURED_AFTER_MS) {
            return measuredFor * (1 - this.fraction) / measured;
        }
        return expected * (1 - this.fraction);
    }
}
