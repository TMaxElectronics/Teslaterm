import React, {useEffect, useRef, useState} from "react";
import {Modal} from "react-bootstrap";
import {MixerSnapshot, VolumeKey, VolumeSetting} from "../../common/MixerTypes";
import {Hint} from "../TTWidgets";
import {actions} from "./Actions";
import {isArmed} from "./CoilModel";
import {ScreenModel} from "./ScreenModel";

/*
 * Volumes turned down in the Advanced view keep working in the Standard view, which can't show or change them (it has
 * no volume faders). So it asks whether to keep them: when the view is switched to Standard, and there when a song (or
 * Live mode) brings its saved volumes. Not while a coil is armed or TR runs (the reset would raise the output, and Esc
 * belongs to the E-stop then), nor in show mode: the question comes afterwards.
 */

const CHOICE_KEY = 'tt.volume-question';

type Choice = 'keep' | 'reset';

/** "Always ..." counts until Teslaterm is closed: the session storage also outlasts a reload of the window */
function rememberedChoice(): Choice | undefined {
    try {
        const stored = sessionStorage.getItem(CHOICE_KEY);
        return stored === 'keep' || stored === 'reset' ? stored : undefined;
    } catch (e) {
        return undefined;
    }
}

function rememberChoice(choice: Choice) {
    try {
        sessionStorage.setItem(CHOICE_KEY, choice);
    } catch (e) {
        // Asks again next time
    }
}

/** The volumes that aren't at 100 %, except track volumes that are the file's own (CC 7): they belong to the song */
export function reducedVolumes(mixer: MixerSnapshot): VolumeKey[] {
    // As the faders show them: whole percent
    const full = (volume: VolumeSetting, file = 100) => {
        const shown = Math.round(volume.volumePercent);
        return shown === 100 || shown === Math.round(file);
    };
    const result: VolumeKey[] = [];
    if (!full(mixer.master)) {
        result.push({});
    }
    for (const [coil, volume] of Object.entries(mixer.coils)) {
        if (!full(volume)) {
            result.push({coil: Number(coil)});
        }
    }
    for (const track of mixer.tracks) {
        if (!full(track.volume, track.fileVolume)) {
            result.push({channel: track.id});
        }
        for (const [coil, volume] of Object.entries(track.perCoil)) {
            if (!full(volume)) {
                result.push({channel: track.id, coil: Number(coil)});
            }
        }
    }
    return result;
}

export function VolumeQuestion(props: {
    model: ScreenModel, standard: boolean, trRunning: boolean,
    // The song (MixerSnapshot.songLoad) that was already asked about before a reload or the VMS editor
    askedSong?: number,
}) {
    const {model, standard} = props;
    const {mixer} = model;
    const [open, setOpen] = useState(false);
    const asked = useRef(props.askedSong);
    const blocked = model.showMode || props.trRunning || model.coils.some(isArmed);
    const reduced = reducedVolumes(mixer);
    // Like moving the faders by hand: saved with the song
    const reset = () => reduced.forEach((key) => actions.setVolume(key, {volumePercent: 100}));
    useEffect(() => {
        if (!standard) {
            asked.current = undefined;
            setOpen(false);
        } else if (blocked) {
            if (open) {
                asked.current = undefined;
                setOpen(false);
            }
        } else if (mixer.songLoad !== undefined && asked.current !== mixer.songLoad) {
            asked.current = mixer.songLoad;
            const choice = reduced.length > 0 ? rememberedChoice() : 'keep';
            if (choice === 'reset') {
                reset();
            }
            setOpen(choice === undefined);
        }
    }, [standard, blocked, mixer]);
    const answer = (choice: Choice, always: boolean) => {
        if (always) {
            rememberChoice(choice);
        }
        if (choice === 'reset') {
            reset();
        }
        setOpen(false);
    };
    const button = (label: string, hint: string, choice: Choice, always: boolean) => <Hint hint={hint}>
        <button type={'button'} className={'btn btn-outline-secondary'} onClick={() => answer(choice, always)}>
            {label}
        </button>
    </Hint>;
    return <Modal show={open} onHide={() => answer('keep', false)} centered className={'tt-confirm'}>
        <Modal.Header closeButton>
            <Modal.Title>Keep the volumes?</Modal.Title>
        </Modal.Header>
        <Modal.Body>Some volumes aren't at 100 %, and only the Advanced view can show or change them.</Modal.Body>
        <Modal.Footer className={'tt-volume-question'}>
            {button('Set to 100 %', 'Track volumes that come from the song\'s file stay.', 'reset', false)}
            {/* Without a hint: it has the focus, which would show it right away */}
            <button type={'button'} className={'btn btn-primary'} autoFocus onClick={() => answer('keep', false)}>
                Keep
            </button>
            {button('Always set to 100 %', 'Sets them to 100 % without asking until Teslaterm is closed.', 'reset', true)}
            {button('Always keep', 'Keeps them without asking until Teslaterm is closed.', 'keep', true)}
        </Modal.Footer>
    </Modal>;
}
