import {Block, BlockId, BlockMap, ConstantOrValue, KnownValue, ModulationType, NoteOffBehavior, Program} from "./VMS";
import {changesValue, isDelay, OLD_JUMP_WAIT_MS} from "./VMSDelays";
import {isMappedVariable, rangeFactor} from "./VMSRanges";
import {MAX_SINE_STEP} from "./VMSSpeed";
import {isMidiCC, MAX_ABSOLUTE_HZ, MIN_ABSOLUTE_HZ, MODULATION_INFO, sourceName, targetInfo} from "./VMSUnits";
import {drumRangeText, isDrumProgram} from "./GMDrums";

/**
 * start: first block of the range. normal: runs while the key is held. inverted: release chain, starts when the key is
 * released (reached through an "off" output). both: reached both ways, which is not allowed.
 */
export type BlockRole = 'start' | 'normal' | 'inverted' | 'unconnected' | 'both';

export function findIn(map: BlockMap, id: BlockId | undefined): Block | undefined {
    return id === undefined ? undefined : map.blocks.find((b) => b.uid === id);
}

function walk(map: BlockMap, starts: BlockId[]): Set<BlockId> {
    const seen = new Set<BlockId>();
    const todo = [...starts];
    while (todo.length > 0) {
        const id = todo.pop();
        const block = findIn(map, id);
        if (!block || seen.has(id)) {
            continue;
        }
        seen.add(id);
        if (!block.persistent) {
            todo.push(...block.outputBlocks);
        }
    }
    return seen;
}

export function computeRoles(map: BlockMap): Map<BlockId, BlockRole> {
    const normal = walk(map, [map.startBlock]);
    const offStarts: BlockId[] = [];
    for (const id of normal) {
        const offBlock = findIn(map, id)?.offBlock;
        if (offBlock !== undefined) {
            offStarts.push(offBlock);
        }
    }
    const inverted = walk(map, offStarts);
    const roles = new Map<BlockId, BlockRole>();
    for (const block of map.blocks) {
        const n = normal.has(block.uid);
        const i = inverted.has(block.uid);
        roles.set(block.uid, n && i ? 'both' : block.uid === map.startBlock ? 'start' : n ? 'normal' :
            i ? 'inverted' : 'unconnected');
    }
    return roles;
}

/**
 * Keeps the firmware's note-off behaviour in line with the graph (release-chain blocks are INVERTED), and drops the
 * next blocks of sustain blocks (the firmware never starts them).
 */
export function normalizeMap(map: BlockMap) {
    for (const block of map.blocks) {
        if (block.persistent && isDelay(block)) {
            // A Delay waits once and goes on: it can't sustain
            block.persistent = false;
        }
        if (block.persistent && block.outputBlocks.length > 0) {
            block.outputBlocks = [];
        }
    }
    const roles = computeRoles(map);
    for (const block of map.blocks) {
        const inverted = roles.get(block.uid) === 'inverted';
        block.offBehavior = inverted ? NoteOffBehavior.INVERTED : NoteOffBehavior.NORMAL;
        if (inverted && block.persistent) {
            // A release block can't be held: nothing releases it (sustain is only for blocks while the key is held)
            block.persistent = false;
        }
    }
}

export interface Issue {
    // info: not a problem, just worth knowing
    level: 'error' | 'warning' | 'info';
    message: string;
    mapIndex?: number;
    blockId?: BlockId;
}

/** Ranges of a program whose notes overlap (each pair once, by index) */
export function rangeCollisions(program: Program): Array<[number, number]> {
    const result: Array<[number, number]> = [];
    program.maps.forEach((map, a) => {
        for (let b = a + 1; b < program.maps.length; ++b) {
            const x = map.options;
            const y = program.maps[b].options;
            if (x.startNote <= y.endNote && y.startNote <= x.endNote) {
                result.push([a, b]);
            }
        }
    });
    return result;
}

/*
 * Stuck-note check: a small simulation of the firmware's VMS (VMS.c) over the sets of blocks that can run at the same
 * time.
 * - A block that reaches its target starts its next blocks and ends. A sustain block keeps running instead (and never
 *   starts next blocks). A sine never reaches its target, so it runs until the key is released.
 * - Releasing the key ends every running (normal) block and starts its off block. A block without an off block just
 *   ends; the release blocks of the other running blocks keep going. If none of them has an off block, current
 *   firmware silences the voice, released firmware leaves it at its last values: stuck if it still sounds (a warning,
 *   since current firmware handles it).
 * - The note ends when the volume (or the ontime) is 0, or with a finite burst (burst length above 0, also one that
 *   can't reach 0 from a variable): the voice plays the rest of the pulses and stops (user 2026-12-27: a burst is a
 *   valid end). A sustain block that keeps writing the burst length starts a new burst every period: no end. If no
 *   block is left running while the note still sounds, nothing ever changes it again: the note is stuck until its
 *   voice is reused.
 * Values are tracked as "zero / not zero" from the targets of the blocks that finished, which is enough for envelopes.
 */

interface SimState {
    // Running blocks, sorted; "<id>" = still moving towards its target, "<id>!" = settled (sustain block at its
    // target, or a sine)
    running: string[];
    volumeZero: boolean;
    ontimeZero: boolean;
    // The last burst length written is above 0 (VMSW_startNote clears it: continuous)
    burstFinite: boolean;
    // The block that finished last (for the messages)
    last?: BlockId;
}

const MAX_STATES = 3000;

function isZero(factor: ConstantOrValue) {
    // A value taken from a controller etc. may be 0: give it the benefit of the doubt
    return factor.type === 'constant' ? factor.value === 0 : factor.rangeStart <= 0;
}

/** A burst length that is above 0 for sure: a constant, or a variable whose range stays above 0 */
function isFiniteBurst(factor: ConstantOrValue) {
    return factor.type === 'constant' ? factor.value > 0 : factor.rangeStart > 0 && factor.rangeEnd > 0;
}

function stateKey(state: SimState) {
    return state.running.join(',') + (state.volumeZero ? 'V' : 'v') + (state.ontimeZero ? 'O' : 'o') +
        (state.burstFinite ? 'B' : 'b');
}

/**
 * The note ends from here: silent, or a finite burst that no running block starts again (a sustain block on the burst
 * length writes it every period, and every write starts a new burst)
 */
function silent(state: SimState, map?: BlockMap) {
    if (state.volumeZero || state.ontimeZero) {
        return true;
    }
    return state.burstFinite && !state.running.some((e) => {
        const block = map && findIn(map, Number(e.replace('!', '')));
        return block && changesValue(block) && block.target === KnownValue.burstLength;
    });
}

interface Simulation {
    stuck?: SimState;
    // All states that were reached (without the stuck one)
    states: SimState[];
    incomplete: boolean;
}

function entryFor(map: BlockMap, id: BlockId) {
    const block = findIn(map, id);
    return block?.modulation.type === ModulationType.sine ? `${id}!` : `${id}`;
}

function addEntries(map: BlockMap, running: string[], ids: BlockId[]) {
    const result = [...running];
    for (const id of ids) {
        const entry = entryFor(map, id);
        // The firmware starts a block twice if two blocks lead to it; more copies don't change the outcome
        if (findIn(map, id) && result.filter((e) => e === entry).length < 2) {
            result.push(entry);
        }
    }
    return result.sort();
}

function applyTarget(state: SimState, block: Block): SimState {
    const result = {...state, last: block.uid};
    if (!changesValue(block)) {
        return result;
    }
    if (block.target === KnownValue.volume) {
        result.volumeZero = isZero(block.targetFactor);
    } else if (block.target === KnownValue.onTime) {
        result.ontimeZero = isZero(block.targetFactor);
    } else if (block.target === KnownValue.burstLength) {
        result.burstFinite = isFiniteBurst(block.targetFactor);
    }
    return result;
}

/** Runs the blocks until nothing changes any more, in every possible order */
function simulate(map: BlockMap, start: SimState, budget: {left: number}): Simulation {
    const seen = new Set<string>();
    const states: SimState[] = [];
    const todo = [start];
    let incomplete = false;
    while (todo.length > 0) {
        const state = todo.pop();
        const key = stateKey(state);
        if (seen.has(key)) {
            continue;
        }
        if (--budget.left < 0) {
            incomplete = true;
            break;
        }
        seen.add(key);
        states.push(state);
        const moving = [...new Set(state.running.filter((e) => !e.endsWith('!')))];
        if (moving.length === 0) {
            // Nothing changes any more. Without running blocks, the note ends only if it is silent already.
            if (state.running.length === 0 && !silent(state, map)) {
                return {incomplete, states, stuck: state};
            }
            continue;
        }
        for (const entry of moving) {
            const block = findIn(map, Number(entry));
            const index = state.running.indexOf(entry);
            const rest = [...state.running.slice(0, index), ...state.running.slice(index + 1)];
            const after = applyTarget(state, block);
            if (block.persistent) {
                todo.push({...after, running: [...rest, `${block.uid}!`].sort()});
            } else {
                todo.push({...after, running: addEntries(map, rest, block.outputBlocks)});
            }
        }
    }
    return {incomplete, states};
}

/**
 * Blocks that can run at the same time and change the same value (e.g. two paths that both change the volume): they
 * overwrite each other every period. Returns each pair once.
 */
function writeConflicts(map: BlockMap, states: SimState[]): Array<[Block, Block]> {
    const result = new Map<string, [Block, Block]>();
    for (const state of states) {
        const blocks = state.running.map((e) => findIn(map, Number(e.replace('!', ''))))
            .filter((b) => b && changesValue(b));
        for (let i = 0; i < blocks.length; ++i) {
            for (let j = i + 1; j < blocks.length; ++j) {
                const [a, b] = blocks[i].uid <= blocks[j].uid ? [blocks[i], blocks[j]] : [blocks[j], blocks[i]];
                if (a.target === b.target && (a.uid !== b.uid || a.modulation.type !== ModulationType.step)) {
                    result.set(`${a.uid}/${b.uid}`, [a, b]);
                }
            }
        }
    }
    return [...result.values()];
}

function list(ids: BlockId[]) {
    const unique = [...new Set(ids)].map((id) => `#${id}`);
    return unique.length <= 1 ? unique.join('') : unique.slice(0, -1).join(', ') + ' and ' + unique[unique.length - 1];
}

function checkStuckNotes(map: BlockMap, label: string, mapIndex: number): Issue[] {
    const issues: Issue[] = [];
    const budget = {left: MAX_STATES};
    // VMSW_startNote: volume starts at 0, ontime at 100 %
    const held = simulate(map, {
        burstFinite: false, ontimeZero: false, running: addEntries(map, [], [map.startBlock]), volumeZero: true,
    }, budget);
    if (held.stuck) {
        const last = held.stuck.last;
        issues.push({
            blockId: last,
            level: 'error',
            mapIndex,
            message: `${label}: while the key is held, all blocks can finish${last !== undefined ? ` (the last one is ` +
                `#${last})` : ''} with the volume still up. Nothing ends the note then: it gets stuck. Make the last ` +
                'block a sustain block, bring the volume to 0 at the end, or end with a burst (burst length of 1 or ' +
                'more: the note stops after its pulses).',
        });
    }
    const allStates = [...held.states];
    // Releasing the key at any point of the held part
    const checkedReleases = new Set<string>();
    for (const state of held.states) {
        if (state.running.length === 0) {
            continue;
        }
        const ids = state.running.map((e) => Number(e.replace('!', '')));
        const offBlocks = ids.map((id) => findIn(map, id)?.offBlock).filter((id) => id !== undefined);
        if (offBlocks.length === 0) {
            // No release starts. Current firmware silences the voice then (VMS_nextBlock, VMS_silenceVoice); released
            // firmware only removes the blocks and the voice keeps its last values: stuck if it still sounds. A
            // warning, not an error: only older firmware gets it wrong. Not a state that lasts only a few ms: a Jump
            // or Delay that waits at most OLD_JUMP_WAIT_MS before it moves on (current firmware runs a Jump at once,
            // older firmware first waits its period; older firmware gets a Delay as a Jump that waits its time,
            // withoutDelayBlocks). A longer wait counts: a release during it gets stuck on older firmware.
            const shortWait = state.running.some((e) => {
                const block = e.endsWith('!') ? undefined : findIn(map, Number(e));
                return block && [ModulationType.step, ModulationType.delay].includes(block.modulation.type) &&
                    block.periodMS <= OLD_JUMP_WAIT_MS;
            });
            if (!shortWait && !silent(state, map)) {
                issues.push({
                    blockId: ids[0],
                    level: 'warning',
                    mapIndex,
                    message: `${label}: if the key is released while ${list(ids)} ${ids.length > 1 ? 'run' : 'runs'}, ` +
                        `nothing starts (no off block) and the volume is still up. Current UD3 firmware cuts the ` +
                        'note then, older firmware keeps it playing: it gets stuck. Connect an off block (bottom dot) ' +
                        'that brings the volume to 0 (or ends with a burst).',
                });
                break;
            }
            continue;
        }
        const releaseStart: SimState = {...state, last: undefined, running: addEntries(map, [], offBlocks)};
        const key = stateKey(releaseStart);
        if (checkedReleases.has(key)) {
            continue;
        }
        checkedReleases.add(key);
        const release = simulate(map, releaseStart, budget);
        allStates.push(...release.states);
        held.incomplete ||= release.incomplete;
        const settledLoud = release.states.find((s) =>
            s.running.length > 0 && s.running.every((e) => e.endsWith('!')) && !silent(s, map));
        const stuck = release.stuck || settledLoud;
        if (stuck) {
            issues.push({
                blockId: offBlocks[0],
                level: 'error',
                mapIndex,
                message: `${label}: if the key is released while ${list(ids)} ${ids.length > 1 ? 'run' : 'runs'}, ` +
                    `the release blocks (starting with ${list(offBlocks)}) ${stuck === settledLoud ?
                        'keep running' : 'end'} with the volume still up. The note gets stuck. Let the release end ` +
                    'with the volume at 0 (or with a burst of 1 pulse or more).',
            });
            break;
        }
    }
    for (const [a, b] of writeConflicts(map, allStates)) {
        const what = targetInfo(a.target).name.toLowerCase();
        issues.push({
            blockId: b.uid,
            level: 'warning',
            mapIndex,
            message: a.uid === b.uid ?
                `${label}: block #${a.uid} can run twice at the same time (two blocks lead to it), both changing the ` +
                `${what}` :
                `${label}: blocks #${a.uid} and #${b.uid} can run at the same time and both change the ${what}. ` +
                'They overwrite each other every period.',
        });
    }
    if (held.incomplete) {
        issues.push({
            level: 'warning',
            mapIndex,
            message: `${label} has too many possible block orders to check for stuck notes completely`,
        });
    }
    return issues;
}

// A sustain Jump on the burst length that repeats faster than this hardly leaves a pause between the bursts
const BURST_REPEAT_MIN_MS = 50;
// A sustain block notices the key release only when it runs (VMS.c VMS_calculateValue): above this period that is
// audibly late
const SUSTAIN_RELEASE_LATE_MS = 100;

function writesBurst(block: Block) {
    return changesValue(block) && block.target === KnownValue.burstLength;
}

function raisesVolume(block: Block) {
    return changesValue(block) && block.target === KnownValue.volume &&
        !(block.targetFactor.type === 'constant' && block.targetFactor.value === 0);
}

/**
 * Paths from the start block on which a block turns the volume up before any block has set the burst length, and a
 * block later on sets it: [the burst block, the volume block], each burst block once
 */
function volumeBeforeBurst(map: BlockMap): Array<[Block, Block]> {
    const found = new Map<BlockId, [Block, Block]>();
    const seen = new Set<string>();
    const todo: Array<{id: BlockId, burstSet: boolean, volume?: Block}> = [{burstSet: false, id: map.startBlock}];
    while (todo.length > 0) {
        const {id, burstSet, volume} = todo.pop();
        const block = findIn(map, id);
        const key = `${id}|${burstSet ? 'b' : volume ? 'v' : '-'}`;
        if (!block || seen.has(key)) {
            continue;
        }
        seen.add(key);
        let state = {burstSet, volume};
        if (writesBurst(block)) {
            if (!burstSet && volume && !found.has(block.uid)) {
                found.set(block.uid, [block, volume]);
            }
            state = {burstSet: true, volume};
        } else if (raisesVolume(block) && !burstSet && !volume) {
            state = {burstSet, volume: block};
        }
        if (!block.persistent) {
            todo.push(...block.outputBlocks.map((next) => ({...state, id: next})));
        }
    }
    return [...found.values()];
}

/**
 * The value(s) a block writes to the absolute frequency outside MIN_ABSOLUTE_HZ..MAX_ABSOLUTE_HZ (in Hz, after the
 * unit conversion), as text; undefined if inside, or not known (a variable used as it is)
 */
function absoluteFrequencyOutside(block: Block): string | undefined {
    if (!changesValue(block) || block.target !== KnownValue.freqCurrent) {
        return undefined;
    }
    const info = targetInfo(KnownValue.freqCurrent);
    // A sine doesn't use its target value: what it sets swings around its centre
    const value = block.modulation.type === ModulationType.sine ? block.modulation.offset : block.targetFactor;
    let ends: number[];
    if (value.type === 'constant') {
        ends = [info.toDisplay(value.value)];
    } else if (isMappedVariable(value)) {
        // Firmware units (×1,000,000 of the model value) at both ends of the source
        const factor = rangeFactor(value);
        const high = value.value === KnownValue.freqCurrent ? value.rangeStart + (value.rangeEnd - value.rangeStart) / 2 :
            value.rangeEnd;
        ends = [value.rangeStart * factor, high * factor].map((raw) => info.toDisplay(raw / 1e6));
    } else {
        return undefined;
    }
    const bad = ends.filter((hz) => hz < MIN_ABSOLUTE_HZ - 1e-6 || hz > MAX_ABSOLUTE_HZ + 1e-6);
    return bad.length === 0 ? undefined : bad.map((hz) => `${+hz.toFixed(1)} Hz`).join(' and ');
}

/** Burst length (KnownValue.burstLength): blocks that would make the note play continuously, and how it sounds */
function checkBurst(map: BlockMap, label: string, mapIndex: number, roles: Map<BlockId, BlockRole>): Issue[] {
    const issues: Issue[] = [];
    let used = false;
    for (const block of map.blocks) {
        const role = roles.get(block.uid);
        if (!writesBurst(block) || role === 'unconnected') {
            continue;
        }
        used = true;
        const where = {blockId: block.uid, mapIndex};
        if (block.modulation.type !== ModulationType.step) {
            issues.push({
                ...where,
                level: 'warning',
                message: `Block #${block.uid} changes the burst length as a ${MODULATION_INFO[block.modulation.type]
                    .name} block: it sets a new length every period, and every time a new burst starts. So the ` +
                    'note plays almost continuously. Use a Jump (as a sustain block it starts a burst every period).',
            });
        } else if (block.persistent && block.periodMS < BURST_REPEAT_MIN_MS) {
            issues.push({
                ...where,
                level: 'warning',
                message: `Block #${block.uid} starts a new burst every ${block.periodMS} ms (a sustain Jump sets ` +
                    'its value again every period, and every time a burst starts again). That close together it ' +
                    'sounds almost continuous. For one burst per note untick "Sustain"; for a rhythm loop a Delay ' +
                    '(the time between the bursts) and a burst length Jump (template "5 pulses every beat").',
            });
        }
        const value = block.targetFactor;
        if (value.type === 'value' && isMappedVariable(value)) {
            const factor = rangeFactor(value);
            const frequency = value.value === KnownValue.freqCurrent;
            const ends = frequency ? ['0 Hz', '10 kHz'] : isMidiCC(value.value) ? ['CC 0', 'CC 127'] : ['0', '1'];
            const low = value.rangeStart * factor;
            const high = (frequency ? value.rangeStart + (value.rangeEnd - value.rangeStart) / 2 : value.rangeEnd) *
                factor;
            // The UD3 counts a length between 0 and 1 as 1 pulse: only 0 (or less) means continuous
            if (Math.min(low, high) <= 0) {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} takes the burst length from ${sourceName(value.value)}, and at ` +
                        `${low <= high ? ends[0] : ends[1]} that gives 0 pulses, which means no burst: the note ` +
                        'plays continuously there. Let the range start at 1 pulse or more.',
                });
            }
        }
    }
    for (const [burst, volume] of volumeBeforeBurst(map)) {
        issues.push({
            blockId: burst.uid,
            level: 'warning',
            mapIndex,
            message: `Block #${burst.uid} sets the burst length after block #${volume.uid} turned the volume up: ` +
                'until then the note plays continuously. Put the burst length Jump first and the volume after it ' +
                '(notes start silent, like with noise).',
        });
    }
    if (used && map.options.noteFrequency.type === 'offset') {
        issues.push({
            level: 'info',
            mapIndex,
            message: `${label} plays bursts at the note's pitch. The UD3 keeps the duty cycle the same at every pitch, ` +
                'so the pulses are longer (stronger) on low notes and shorter on high ones. For a click that is ' +
                'equally strong on every key, give the range a fixed frequency.',
        });
    }
    return issues;
}

export function validateProgram(program: Program): Issue[] {
    const issues: Issue[] = [];
    if (program.maps.length === 0) {
        issues.push({level: 'warning', message: 'No note ranges: the UD3 plays its built-in default sound'});
    }
    for (const [a, b] of rangeCollisions(program)) {
        issues.push({
            level: 'info',
            mapIndex: a,
            message: `Range ${a + 1} and range ${b + 1} overlap: notes in both play two voices at once`,
        });
    }
    program.maps.forEach((map, mapIndex) => {
        // In a drum map the range is named by its drum(s) too
        const label = `Range ${mapIndex + 1}` + (isDrumProgram(program) ? ` (${drumRangeText(map.options)})` : '');
        if (!findIn(map, map.startBlock)) {
            issues.push({level: 'error', mapIndex, message: `${label} has no start block`});
            return;
        }
        let broken = false;
        const roles = computeRoles(map);
        // VMSW_startNote clears the voice: volume and noise start at 0 %, ontime and frequency at 100 %
        const raisesVolume = map.blocks.some((b) => (roles.get(b.uid) === 'start' || roles.get(b.uid) === 'normal') &&
            changesValue(b) && b.target === KnownValue.volume && !(b.targetFactor.type === 'constant' && b.targetFactor.value === 0));
        if (!raisesVolume) {
            issues.push({
                level: 'warning',
                mapIndex,
                message: `${label}: no block turns the volume up. Notes start at 0 % volume, so they stay silent.`,
            });
        }
        for (const block of map.blocks) {
            const where = {blockId: block.uid, mapIndex};
            const role = roles.get(block.uid);
            for (const next of block.outputBlocks) {
                if (!findIn(map, next)) {
                    broken = true;
                    issues.push({...where, level: 'error', message: `Block #${block.uid} links to missing block #${next}`});
                }
            }
            if (block.offBlock !== undefined && !findIn(map, block.offBlock)) {
                broken = true;
                issues.push({...where, level: 'error', message: `Block #${block.uid}: off output links to missing block`});
            }
            if (role === 'both') {
                issues.push({
                    ...where,
                    level: 'error',
                    message: `Block #${block.uid} runs both while the key is held and after release. Split it into ` +
                        'two blocks.',
                });
            } else if (role === 'unconnected') {
                issues.push({...where, level: 'warning', message: `Block #${block.uid} is not connected and never runs`});
            }
            if (isDelay(block) && block.outputBlocks.length === 0 && role !== 'unconnected') {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} is a Delay without next blocks: it waits and starts nothing, so it ` +
                        'does nothing. Connect the blocks it should start after the wait.',
                });
            }
            if (changesValue(block) && block.target === KnownValue.portamento && !map.options.enablePortamento &&
                role !== 'unconnected') {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} changes the portamento, but "Glide" is off for ${label.toLowerCase()}: ` +
                        'it has no effect. Tick "Glide" in the note range options.',
                });
            }
            if (block.persistent && block.periodMS > SUSTAIN_RELEASE_LATE_MS && (role === 'start' || role === 'normal')) {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} is a sustain block with a period of ${block.periodMS} ms: it ` +
                        'notices the key release only when it runs, so the release can start up to ' +
                        `${block.periodMS} ms late. Give it a shorter period (5 ms is usual). To repeat something ` +
                        'slowly, loop a Delay and a Jump instead (like the template "5 pulses every beat").',
                });
            }
            const outside = absoluteFrequencyOutside(block);
            if (outside) {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} ${block.modulation.type === ModulationType.sine ?
                        'swings the absolute frequency around' : 'sets the absolute frequency to'} ${outside}, ` +
                        'outside 1 to 20000 Hz. Enter a frequency in that range.',
                });
            }
            const sineStep = block.modulation.type === ModulationType.sine &&
                block.modulation.timeIncrement.type === 'constant' ? Math.trunc(block.modulation.timeIncrement.value) :
                undefined;
            if (sineStep !== undefined && (sineStep < 1 || sineStep > MAX_SINE_STEP) && role !== 'unconnected') {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: sineStep < 1 ? `Block #${block.uid} is a sine with a step of ${sineStep}: it doesn't swing ` +
                        'at all. Set its frequency.' : `Block #${block.uid} is a sine with a step of ${sineStep} per ` +
                        `period: fewer than 4 updates per swing, so it doesn't swing properly (at a step of 255 or 510 ` +
                        'not at all). Set its frequency (at most 50 Hz at a period of 5 ms).',
                });
            }
            if (block.modulation.type === ModulationType.sine && block.outputBlocks.length > 0 && !block.persistent) {
                issues.push({
                    ...where,
                    level: 'warning',
                    message: `Block #${block.uid} is a sine: it never reaches a target, so its next blocks never start`,
                });
            }
        }
        issues.push(...checkBurst(map, label, mapIndex, roles));
        // Noise turns HyperVoice off (SignalGenerator: no HyperVoice pulses while a voice has noise)
        const connected = map.blocks.filter((b) => roles.get(b.uid) !== 'unconnected' && changesValue(b));
        const noise = connected.find((b) => b.target === KnownValue.noise && !(b.modulation.type === ModulationType.step &&
            b.targetFactor.type === 'constant' && b.targetFactor.value <= 0));
        const hyperVoice = connected.find((b) => b.target === KnownValue.HyperVoice_Count &&
            !(b.modulation.type === ModulationType.step && b.targetFactor.type === 'constant' &&
                b.targetFactor.value < 1));
        if (noise && hyperVoice) {
            issues.push({
                blockId: noise.uid,
                level: 'info',
                mapIndex,
                message: `${label} uses noise (block #${noise.uid}) and HyperVoice (block #${hyperVoice.uid}). While ` +
                    'the noise is above 0 %, the UD3 plays no HyperVoice pulses.',
            });
        }
        if (!broken) {
            issues.push(...checkStuckNotes(map, label, mapIndex));
        }
    });
    return issues;
}
