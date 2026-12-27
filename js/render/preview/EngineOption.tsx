import {webUtils} from "electron";
import React, {useEffect, useRef, useState} from "react";
import {Form} from "react-bootstrap";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {IPC_CONSTANTS_TO_RENDERER} from "../../common/IPCConstantsToRenderer";
import {PreviewEngineChoice, PreviewEngineInfo} from "../../common/PreviewEngines";
import {processIPC} from "../ipc/IPCProvider";
import {useIPCListener} from "../TTComponent";
import {Hint, Icon} from "../TTWidgets";

function valueOf(choice: PreviewEngineChoice | undefined) {
    return !choice ? 'auto' : choice.mode === 'release' ? `release ${choice.version}` : choice.mode;
}

/**
 * The option "Preview engine": what plays coils on this PC and the VMS editor's preview. On the connect screen
 * (advanced options) and, while connected, in the playback options
 */
export function EngineOption(props: {
    id: string,
    choice: PreviewEngineChoice | undefined,
    setChoice: (choice: PreviewEngineChoice | undefined) => any,
}) {
    const {choice} = props;
    const picker = useRef<HTMLInputElement>(null);
    const [info, setInfo] = useState<PreviewEngineInfo>();
    const asked = JSON.stringify(choice ?? null);
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.preview.engineInfo, setInfo);
    useEffect(() => processIPC.send(IPC_CONSTANTS_TO_MAIN.preview.describeEngine, choice), [asked]);
    const current = info?.choice === asked ? info : undefined;
    const releases = [...(info?.releases ?? [])];
    if (choice?.mode === 'release' && !releases.includes(choice.version)) {
        releases.push(choice.version);
    }
    const choose = (value: string) => {
        if (value === 'file') {
            // Stays as it was until a file is chosen
            picker.current?.click();
        } else {
            props.setChoice(value === 'auto' ? undefined : value === 'builtIn' ? {mode: 'builtIn'} :
                {mode: 'release', version: value.replace('release ', '')});
        }
    };
    return <div>
        <input
            ref={picker}
            type={'file'}
            accept={'.wasm'}
            style={{display: 'none'}}
            onChange={(ev) => {
                const file = ev.target.files?.[0];
                ev.target.value = '';
                if (file) {
                    props.setChoice({file: webUtils.getPathForFile(file), mode: 'file'});
                }
            }}
        />
        <label htmlFor={props.id}>
            <span className={'tt-option-title'}>Preview engine</span>
            <span className={'tt-option-desc'}>The UD3 firmware code that plays the coils and VMS presets on this PC.</span>
        </label>
        <div className={'tt-engine-option'}>
            <Hint hint={choice ? 'Plays every coil with this engine as it is, whatever firmware the coil has.' :
                'Every coil sounds like its own firmware, as far as that is known.'}>
                <Form.Select
                    id={props.id}
                    size={'sm'}
                    value={valueOf(choice)}
                    onChange={(ev) => choose(ev.target.value)}
                >
                    <option value={'auto'}>Automatic</option>
                    <option value={'builtIn'}>Built-in</option>
                    {releases.map((version) => <option key={version} value={`release ${version}`}>
                        UD3 {version} release
                    </option>)}
                    <option value={'file'}>From a file…</option>
                </Form.Select>
            </Hint>
            {choice?.mode === 'file' && <>
                <span className={'tt-vms-file-path'} title={choice.file}>{choice.file.replace(/^.*[\\/]/, '')}</span>
                <button type={'button'} className={'btn btn-outline-secondary btn-sm'}
                    onClick={() => picker.current?.click()}>Choose…</button>
            </>}
        </div>
        {current?.problem ? <div className={'tt-option-desc tt-text-warn'}>
            <Icon name={'exclamation-triangle'}/> {current.problem}: the built-in engine plays instead.
        </div> : choice?.mode === 'file' && current && <div className={'tt-option-desc'}>
            {current.description ? `Firmware ${current.description}` : 'No firmware version given with this file.'}
        </div>}
    </div>;
}
