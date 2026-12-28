import React, {useState} from "react";
import {Modal} from "react-bootstrap";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER, VMSSyncQuestion} from "../../common/IPCConstantsToRenderer";
import {processIPC} from "../ipc/IPCProvider";
import {useIPCListener} from "../TTComponent";
import {Hint, Icon} from "../TTWidgets";

/**
 * Asked when a coil connects that may hold other VMS presets than Teslaterm's (docs 04: Teslaterm assumes the coils
 * hold its presets): either Teslaterm's presets go to the coil, or the coil's presets are read and become Teslaterm's.
 */
export function VMSSyncDialog() {
    const [questions, setQuestions] = useState<VMSSyncQuestion[]>([]);
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.vms.syncQuestion, (question) => setQuestions((old) => [
        ...old.filter((q) => q.coil !== question.coil), question,
    ]));
    const current = questions[0];
    const answer = (what: 'send' | 'load') => {
        if (what === 'send') {
            processIPC.send(IPC_CONSTANTS_TO_MAIN.vms.syncAnswer, [current.coil, true]);
        } else {
            processIPC.send(IPC_CONSTANTS_TO_MAIN.vms.loadFromCoil, current.coil);
        }
        setQuestions((old) => old.slice(1));
    };
    // One of the two answers is needed: no closing without one
    return <Modal show={!!current} centered backdrop={'static'} keyboard={false}>
        {current && <>
            <Modal.Header>
                <Modal.Title>VMS presets on {current.coilName}</Modal.Title>
            </Modal.Header>
            <Modal.Body>
                <p>
                    {current.empty ?
                        `${current.coilName} holds no VMS presets (e.g. erased by a firmware update).` :
                        current.known ?
                        `${current.coilName} holds other VMS presets than Teslaterm's "${current.vmsName}".` :
                        `Teslaterm hasn't sent "${current.vmsName}" to ${current.coilName} from this PC yet, so it ` +
                        'can\'t tell which presets it holds.'}
                </p>
            </Modal.Body>
            <Modal.Footer>
                <Hint hint={current.empty ? 'The UD3 holds no presets to load.' :
                    'Use the presets stored on the coil as Teslaterm\'s presets.'}>
                    <button type={'button'} className={'btn btn-outline-secondary'} disabled={current.empty}
                        onClick={() => answer('load')}>
                        <Icon name={'download'}/> Load from the UD3
                    </button>
                </Hint>
                <button type={'button'} className={'btn btn-primary'} onClick={() => answer('send')}>
                    <Icon name={'upload'}/> Send Teslaterm's presets
                </button>
            </Modal.Footer>
        </>}
    </Modal>;
}
