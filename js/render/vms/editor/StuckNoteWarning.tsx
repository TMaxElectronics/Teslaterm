import React, {useEffect, useRef, useState} from "react";
import {Program} from "../../../common/vms/VMS";
import {noteName} from "../../../common/vms/VMSUnits";
import {PreviewEngine, StuckVoice} from "../preview/PreviewEngine";
import {Hint, Icon} from "../../TTWidgets";

// The warning goes away by itself after this long (or on a click)
const SHOW_MS = 20000;

interface Shown {
    programName: string;
    voice: StuckVoice;
}

/**
 * Floating warning over the block graph while previewing: a voice ran out of blocks before its note's end was played
 * (or had no block left at its note-off) while its volume was still above 0. Nothing in the map could turn it off any
 * more; the firmware's safety net cuts it (VMS_silenceVoice), older firmware leaves it sounding: a stuck note. In
 * addition to the program checks (VMSValidation), which can't see every case (e.g. a volume from a variable).
 *
 * A note that ends with a finite burst is not stuck (it stops after its pulses).
 *
 * Once per program until the presets are edited or the preview restarts (new engine). Needs an engine that reports
 * these voices (PreviewState.stuck); with older engines it never shows.
 */
export function StuckNoteWarning(props: {engine?: PreviewEngine, programs: Program[], programIndex: number}) {
    const [shown, setShown] = useState<Shown>();
    // Programs (by index) already warned about since the last edit / preview start
    const warned = useRef(new Set<number>());
    // The subscription outlives renders: read the current props through a ref
    const current = useRef(props);
    current.current = props;
    useEffect(() => {
        warned.current.clear();
        setShown(undefined);
    }, [props.engine, props.programs]);
    useEffect(() => {
        if (!props.engine) {
            return;
        }
        const unsubscribe = props.engine.subscribe((state) => {
            // Volume 0 or ontime 0: the note was silent anyway, nothing to warn about. A finite burst (pending or
            // played) ends the note by itself after its pulses (engines that report it; newer ones don't report such
            // voices at all)
            const voice = state.stuck?.find((v) => v.volume > 0 && (v.onTime === undefined || v.onTime > 0) &&
                !(v.burst > 0));
            const {programIndex, programs} = current.current;
            if (!voice || warned.current.has(programIndex)) {
                return;
            }
            warned.current.add(programIndex);
            setShown({programName: programs[programIndex]?.name || `Program ${programIndex + 1}`, voice});
        });
        return () => {
            unsubscribe();
        };
    }, [props.engine]);
    useEffect(() => {
        if (!shown) {
            return;
        }
        const timer = window.setTimeout(() => setShown(undefined), SHOW_MS);
        return () => window.clearTimeout(timer);
    }, [shown]);
    if (!shown || !props.engine) {
        return null;
    }
    const {voice} = shown;
    const block = voice.blockId === undefined ? 'its last block' :
        voice.blockId === 0xffff ? 'the built-in default block' : `block #${voice.blockId}`;
    const note = voice.note === undefined ? 'A note' : `Note ${noteName(voice.note)}`;
    return <div className={'tt-vstuck'} role={'status'}>
        <Icon name={'exclamation-triangle'} className={'tt-vstuck-icon'}/>
        <div>
            <div className={'tt-vstuck-title'}>This note would get stuck on a coil</div>
            <div>
                {note} in <b>{shown.programName}</b> had no block left running after {block}, while its volume was
                still {Math.round(voice.volume / 1e4)} %. Nothing in the preset could turn it off any more. The preview
                cuts it off here, and so does current UD3 firmware, but older firmware keeps it playing.
            </div>
            <div className={'tt-note'}>
                Fix: the blocks that may be running when the key is released need an off block (their bottom dot),
                and the release has to end with the volume at 0 (e.g. a Jump to 0 %) or with a burst. While the key is
                held, end with a sustain block.
            </div>
        </div>
        <Hint hint={'Close this warning. It comes back for this program after you change the presets or start the ' +
            'preview again.'} placement={'top'}>
            <button type={'button'} className={'btn btn-sm btn-link tt-vstuck-close'} aria-label={'Close warning'}
                onClick={() => setShown(undefined)}>
                <Icon name={'x-lg'}/>
            </button>
        </Hint>
    </div>;
}
