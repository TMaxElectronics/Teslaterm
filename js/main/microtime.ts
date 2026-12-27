export function now(): number {
    const now_bigint = process.hrtime.bigint();
    return Number((now_bigint) / BigInt(1000));
}

// Wall clock (Date.now() * 1000) minus now(). Date.now() counts whole milliseconds: taken anew at every call, times
// that are 20 ms apart came out 19.2 to 21 ms apart. The offset is averaged over the calls instead, and jumps when the
// wall clock does (the PC's time being corrected)
let wallClockOffset: number | undefined;
const WALL_JUMP_US = 5000;
const WALL_FOLLOW = 0.02;

/** Wall clock time in microseconds (Date.now() * 1000 based) of a now() time */
export function toWallClock(time: number): number {
    // The middle of the millisecond Date.now() is in
    const sample = Date.now() * 1000 + 500 - now();
    if (wallClockOffset === undefined || Math.abs(sample - wallClockOffset) > WALL_JUMP_US) {
        wallClockOffset = sample;
    } else {
        wallClockOffset += (sample - wallClockOffset) * WALL_FOLLOW;
    }
    return time + wallClockOffset;
}
