import React, {useContext, useEffect, useState} from "react";
import {Modal} from "react-bootstrap";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER, MediaKeyState} from "../../common/IPCConstantsToRenderer";
import {MediaKeyMode, mediaKeyMode} from "../../common/UIConfig";
import {UIConfigContext} from "../Contexts";
import {processIPC} from "../ipc/IPCProvider";
import {useIPCListener} from "../TTComponent";
import {Hint, Icon} from "../TTWidgets";
import {
    actionOfKey,
    assignShortcut,
    keyName,
    removeShortcut,
    resetShortcuts,
    SHORTCUT_ORDER,
    ShortcutAction,
    shortcutKeys,
    SHORTCUTS,
    useShortcuts,
} from "./Shortcuts";

const MEDIA_KEYS_HINT = 'What the media keys of your keyboard (Play/Pause, Stop, Next, Previous) do in Teslaterm.';

const MEDIA_KEY_MODES: Array<{mode: MediaKeyMode, label: string, note: string}> = [
    {
        label: 'Off (left to other programs)',
        mode: 'off',
        note: 'Off: the media keys stay with other programs such as music players.',
    },
    {
        label: 'Pause and stop only',
        mode: 'stopOnly',
        note: 'Play/Pause pauses the song or stops TR and Stop stops, but the keys never start anything.',
    },
    {
        label: 'All keys (play, pause, stop, next, previous)',
        mode: 'all',
        note: 'Play/Pause works like the Space key, Stop like the Stop button, and Next / Previous change the song.',
    },
];

/** The setting for the keyboard's media keys (main/MediaKeys.ts), with a note if another program holds them */
function MediaKeysSetting() {
    const config = useContext(UIConfigContext);
    const [state, setState] = useState<MediaKeyState>();
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.mediaKeyState, setState);
    // Asked for whenever the dialog opens
    useEffect(() => processIPC.send(IPC_CONSTANTS_TO_MAIN.requestMediaKeyState, undefined), []);
    const mode = state?.mode ?? mediaKeyMode(config);
    const failed = mode !== 'off' ? state?.failed ?? [] : [];
    // Setting the same mode again tries to get the keys again
    const setMode = (mediaKeys: MediaKeyMode) => processIPC.send(IPC_CONSTANTS_TO_MAIN.setUIConfig, {mediaKeys});
    return <div className={'tt-media-keys'}>
        <div className={'tt-media-keys-row'}>
            <label htmlFor={'tt-media-keys'}>Media keys of the keyboard</label>
            <Hint hint={MEDIA_KEYS_HINT}>
                <select
                    id={'tt-media-keys'}
                    className={'form-select form-select-sm'}
                    value={mode}
                    onChange={(ev) => setMode(ev.target.value as MediaKeyMode)}
                >
                    {MEDIA_KEY_MODES.map((m) => <option key={m.mode} value={m.mode}>{m.label}</option>)}
                </select>
            </Hint>
        </div>
        <div className={'tt-note'}>{MEDIA_KEY_MODES.find((m) => m.mode === mode).note}</div>
        {mode === 'all' && <div className={'tt-note tt-media-keys-problem'}>
            <Icon name={'exclamation-triangle'}/> Careful: a headset or remote that presses Play by itself starts
            armed coils; "Pause and stop only" can't.
        </div>}
        {failed.length > 0 && <div className={'tt-note tt-media-keys-problem'} role={'alert'}>
            <Icon name={'exclamation-triangle'}/> Another program (often a music player) holds{' '}
            {failed.join(', ')}: close it, then{' '}
            <button type={'button'} className={'tt-chip-btn'} onClick={() => setMode(mode)}>Try again</button>
        </div>}
    </div>;
}

/** Top bar menu "Keyboard Settings…": the keys of every action, change them like in a DAW's shortcut editor */
export function ShortcutEditor(props: {show: boolean, onHide: () => any}) {
    useShortcuts();
    // The main screen is there: media keys another program held at startup are reported now (a warning in the alarms)
    useEffect(() => processIPC.send(IPC_CONSTANTS_TO_MAIN.requestMediaKeyState, undefined), []);
    // The action waiting for a key press, and a note about the last assignment
    const [listening, setListening] = useState<ShortcutAction>();
    const [note, setNote] = useState<string>();
    useEffect(() => {
        if (!listening) {
            return;
        }
        const onKey = (ev: KeyboardEvent) => {
            const name = keyName(ev);
            if (!name) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            if (name === 'Escape' && listening !== 'estop') {
                // Esc cancels (it stays the E-stop)
                setListening(undefined);
                return;
            }
            const before = actionOfKey(name);
            assignShortcut(listening, name);
            setNote(before && before !== listening ?
                `${name} was taken from "${SHORTCUTS[before].label}"` : undefined);
            setListening(undefined);
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [listening]);
    return <Modal show={props.show} onHide={() => {
        setListening(undefined);
        props.onHide();
    }} centered size={'lg'}>
        <Modal.Header closeButton>
            <Modal.Title>Keyboard Settings</Modal.Title>
        </Modal.Header>
        <Modal.Body>
            <MediaKeysSetting/>
            <div className={'tt-section-label'}>Shortcuts</div>
            <div className={'tt-note'}>
                Click "+" and press a key to assign it; Esc always stays the E-stop.
            </div>
            {note && <div className={'tt-note tt-shortcut-note'}>{note}</div>}
            <table className={'tt-shortcut-table'}>
                <tbody>
                    {SHORTCUT_ORDER.map((action) => <tr key={action}>
                        <td>{SHORTCUTS[action].label}</td>
                        <td>
                            {shortcutKeys(action).map((key) => {
                                const fixed = SHORTCUTS[action].fixed?.includes(key);
                                return <span key={key} className={'tt-kbd tt-shortcut-key'}>
                                    {key}
                                    {!fixed && <button type={'button'} className={'tt-shortcut-remove'}
                                        aria-label={`Remove ${key}`} onClick={() => removeShortcut(action, key)}>
                                        <Icon name={'x'}/>
                                    </button>}
                                </span>;
                            })}
                            {listening === action ?
                                <span className={'tt-shortcut-listen'}>Press a key… (Esc: cancel)</span> :
                                <Hint hint={'Add a key'}>
                                    <button type={'button'} className={'tt-chip-btn'} aria-label={'Add a key'}
                                        onClick={() => setListening(action)}><Icon name={'plus'}/></button>
                                </Hint>}
                        </td>
                    </tr>)}
                </tbody>
            </table>
        </Modal.Body>
        <Modal.Footer>
            <button type={'button'} className={'btn btn-outline-secondary'} onClick={() => {
                resetShortcuts();
                setNote('Back to the default keys');
            }}>Reset to defaults</button>
            <button type={'button'} className={'btn btn-primary'} onClick={props.onHide}>Done</button>
        </Modal.Footer>
    </Modal>;
}
