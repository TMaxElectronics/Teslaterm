import React, {useEffect, useState} from "react";
import {Button, Form, ToggleButton, ToggleButtonGroup} from "react-bootstrap";
import Dropdown from "react-bootstrap/Dropdown";
import {
    CONNECTION_TYPE_INFO,
    ConnectionTarget,
    DEFAULT_BAUDRATE,
    DEFAULT_UDP_PORT,
    DEFAULT_USB_PRODUCT,
    DEFAULT_USB_VENDOR,
    getConnectionTypeInfo,
} from "../../common/ConnectionConfig";
import {isSimulatorType, UD3ConnectionType} from "../../common/constants";
import {IPC_CONSTANTS_TO_MAIN} from "../../common/IPCConstantsToMain";
import {
    AvailableSerialPort, CachedCoilChoice, IPC_CONSTANTS_TO_RENDERER, IUDPConnectionSuggestion,
} from "../../common/IPCConstantsToRenderer";
import {SerialConnectionOptions, SimConnectionOptions, UDPConnectionOptions} from "../../common/SingleConnectionOptions";
import {describeReleaseList, describeSimProgram, getSimProblem, SimChoice, simChoiceKey, SimState} from "../../common/SimProgram";
import {isNewer} from "../../common/UpdateTypes";
import {processIPC} from "../ipc/IPCProvider";
import {useIPCListener} from "../TTComponent";
import {TTDropdown} from "../TTDropdown";
import {Hint, Icon, IconButton} from "../TTWidgets";
import {ConnectedDevices} from "./ConnectedDevices";

export interface DeviceSuggestions {
    serialPorts: AvailableSerialPort[];
    udpDevices: IUDPConnectionSuggestion[];
    // Coils Teslaterm cached the settings of (for a simulated coil); undefined: not known yet
    cachedCoils: CachedCoilChoice[] | undefined;
    // The simulator program chosen last ('' if none yet): new simulated coils start with it
    lastSimProgram: string;
    // The simulators Teslaterm has or can get
    simState: SimState;
    // Windows without WSL: simulated coils can't run
    simNeedsWSL: boolean;
    // Tells how to get WSL
    showWSLHelp: () => any;
}

export interface TargetFormProps {
    target: ConnectionTarget;
    setTarget: (newTarget: ConnectionTarget) => any;
    suggestions: DeviceSuggestions;
    // Unique per form instance, used for element IDs
    idPrefix: string;
}

const COMMON_BAUDRATES = [115_200, 230_400, 460_800, 921_600];

export function connectionTypeIcon(type: UD3ConnectionType) {
    switch (type) {
        case UD3ConnectionType.udp_min:
            return 'ethernet';
        case UD3ConnectionType.serial_min:
            return 'usb-symbol';
        case UD3ConnectionType.serial_plain:
            return 'terminal';
        case UD3ConnectionType.sim_min:
            return 'cpu';
        case UD3ConnectionType.sim_fibernet:
            return 'router';
    }
}

/** A labelled input with an optional explanation shown when hovering the label */
function Field(props: {label: string, hint?: string, htmlFor: string, children: React.ReactNode, wide?: boolean}) {
    return <div className={'tt-field' + (props.wide ? ' tt-field-wide' : '')}>
        <Form.Label htmlFor={props.htmlFor} className={'tt-field-label'}>
            {props.label}
            {props.hint && <Hint hint={props.hint}><Icon name={'question-circle'} className={'tt-field-help'}/></Hint>}
        </Form.Label>
        {props.children}
    </div>;
}

/** What is missing for a simulated coil, as far as known */
export function getSimTargetProblem(target: ConnectionTarget, suggestions: DeviceSuggestions): string | undefined {
    return isSimulatorType(target.type) ? getSimProblem(target.simOptions, suggestions.simState, IS_WINDOWS) : undefined;
}

/** Two-option switch, e.g. "find the coil by port / by USB ID" */
function ModeSwitch<T extends string>(props: {
    name: string,
    value: T,
    options: Array<{value: T, label: string, hint: string}>,
    onChange: (value: T) => any,
}) {
    return <ToggleButtonGroup
        type={'radio'}
        name={props.name}
        value={props.value}
        onChange={props.onChange}
        className={'tt-mode-switch'}
    >
        {props.options.map((option) => (
            <ToggleButton
                key={option.value}
                id={`${props.name}-${option.value}`}
                value={option.value}
                variant={'outline-secondary'}
                size={'sm'}
            >
                <Hint hint={option.hint}>{option.label}</Hint>
            </ToggleButton>
        ))}
    </ToggleButtonGroup>;
}

const NEEDS_WSL = 'Needs WSL (Windows Subsystem for Linux), which is not installed on this PC.';

function ConnectionTypeSelector(props: {
    type: UD3ConnectionType, setType: (type: UD3ConnectionType) => any, simNeedsWSL: boolean, showWSLHelp: () => any,
}) {
    const current = getConnectionTypeInfo(props.type);
    const items = CONNECTION_TYPE_INFO.map((info) => {
        // Looks and reads as disabled, but still answers a click (or Enter): with how to get what is missing
        const blocked = props.simNeedsWSL && isSimulatorType(info.type);
        const select = () => {
            if (blocked) {
                props.showWSLHelp();
            } else if (!info.deprecated && info.type !== current.type) {
                // "Simulated Coil" is both simulator types: it keeps the Fibernet choice
                props.setType(info.type);
            }
        };
        return <Dropdown.Item
            key={info.type}
            onClick={select}
            active={info.type === current.type}
            disabled={info.deprecated}
            className={'tt-type-item' + (blocked ? ' tt-type-item-blocked' : '')}
        >
            <Icon name={connectionTypeIcon(info.type)} className={'tt-type-item-icon'}/>
            <span>
                <span className={'tt-type-item-label'}>{info.label}</span>
                <span className={'tt-type-item-desc'}>{blocked ? NEEDS_WSL : info.hint}</span>
            </span>
        </Dropdown.Item>;
    });
    return <TTDropdown
        title={<><Icon name={connectionTypeIcon(props.type)}/> {current.label}</>}
        variant={'outline-secondary'}
        className={'tt-select-toggle'}
        menuClassName={'tt-type-menu'}
        menuMinWidth={340}
        ariaLabel={'Connection type'}
    >
        {items}
    </TTDropdown>;
}

function SerialFields(props: TargetFormProps & {openBrowser: () => any}) {
    const serial = props.target.serialOptions;
    const set = (update: Partial<SerialConnectionOptions>) => props.setTarget({
        ...props.target, serialOptions: {...serial, ...update},
    });
    const id = props.idPrefix;
    const findBy = <Field label={'Find the UD3 by'} htmlFor={`${id}-findby`} wide>
        <ModeSwitch
            name={`${id}-findby`}
            value={serial.autoconnect ? 'usb' : 'port'}
            onChange={(mode) => set({autoconnect: mode === 'usb'})}
            options={[
                {
                    hint: 'Connect to a fixed port, e.g. COM3.',
                    label: 'Port',
                    value: 'port',
                },
                {
                    hint: 'Find the UD3 by its USB-serial adapter, even when the port name changes.',
                    label: 'USB device ID',
                    value: 'usb',
                },
            ]}
        />
    </Field>;
    const browseButton = <IconButton
        icon={'search'}
        hint={'Show the serial ports found on this computer'}
        onClick={props.openBrowser}
        className={'tt-input-addon'}
    />;
    const location = serial.autoconnect ?
        <>
            <Field label={'Vendor ID'} htmlFor={`${id}-vid`} hint={'USB vendor ID (hex) of the adapter in the UD3'}>
                <div className={'tt-input-with-addon'}>
                    <Form.Control
                        id={`${id}-vid`}
                        value={serial.autoVendorID}
                        placeholder={DEFAULT_USB_VENDOR}
                        onChange={(ev) => set({autoVendorID: ev.target.value})}
                    />
                    {browseButton}
                </div>
            </Field>
            <Field label={'Product ID'} htmlFor={`${id}-pid`} hint={'USB product ID (hex) of the adapter in the UD3'}>
                <Form.Control
                    id={`${id}-pid`}
                    value={serial.autoProductID}
                    placeholder={DEFAULT_USB_PRODUCT}
                    onChange={(ev) => set({autoProductID: ev.target.value})}
                />
            </Field>
        </> :
        <Field label={'Port'} htmlFor={`${id}-port`}>
            <div className={'tt-input-with-addon'}>
                <Form.Control
                    id={`${id}-port`}
                    value={serial.serialPort}
                    placeholder={props.suggestions.serialPorts[0]?.path || 'e.g. COM3'}
                    list={`${id}-port-list`}
                    onChange={(ev) => set({serialPort: ev.target.value})}
                />
                {browseButton}
            </div>
            <datalist id={`${id}-port-list`}>
                {props.suggestions.serialPorts.map((port) => <option key={port.path} value={port.path}>
                    {port.manufacturer}
                </option>)}
            </datalist>
        </Field>;
    return <>
        {findBy}
        {location}
        <Field
            label={'Baud rate'}
            htmlFor={`${id}-baud`}
            hint={`Speed of the serial connection; must match the UD3 (default ${DEFAULT_BAUDRATE})`}
        >
            <Form.Control
                id={`${id}-baud`}
                type={'number'}
                min={1}
                value={Number.isFinite(serial.baudrate) ? serial.baudrate : ''}
                list={`${id}-baud-list`}
                onChange={(ev) => set({baudrate: Number.parseInt(ev.target.value, 10)})}
            />
            <datalist id={`${id}-baud-list`}>
                {COMMON_BAUDRATES.map((rate) => <option key={rate} value={rate}/>)}
            </datalist>
        </Field>
    </>;
}

function UDPFields(props: TargetFormProps & {openBrowser: () => any}) {
    const udp = props.target.udpOptions;
    const set = (update: Partial<UDPConnectionOptions>) => props.setTarget({
        ...props.target, udpOptions: {...udp, ...update},
    });
    const id = props.idPrefix;
    const browseButton = <IconButton
        icon={'search'}
        hint={'Show the UD3s found on the network'}
        onClick={props.openBrowser}
        className={'tt-input-addon'}
    />;
    const location = udp.useDesc ?
        <Field
            label={'UD3 name'}
            htmlFor={`${id}-name`}
            hint={'The name set on the UD3, to find it on the network.'}
        >
            <div className={'tt-input-with-addon'}>
                <Form.Control
                    id={`${id}-name`}
                    value={udp.remoteDesc}
                    list={`${id}-name-list`}
                    onChange={(ev) => set({remoteDesc: ev.target.value})}
                />
                {browseButton}
            </div>
            <datalist id={`${id}-name-list`}>
                {props.suggestions.udpDevices.filter((dev) => dev.desc).map((dev) => (
                    <option key={dev.remoteIP} value={dev.desc}>
                        {dev.remoteIP}{dev.networkName ? ` · ${dev.networkName}` : ''}
                    </option>
                ))}
            </datalist>
        </Field> :
        <Field label={'IP address'} htmlFor={`${id}-ip`}>
            <div className={'tt-input-with-addon'}>
                <Form.Control
                    id={`${id}-ip`}
                    value={udp.remoteIP}
                    placeholder={'e.g. 192.168.0.50'}
                    list={`${id}-ip-list`}
                    onChange={(ev) => set({remoteIP: ev.target.value})}
                />
                {browseButton}
            </div>
            <datalist id={`${id}-ip-list`}>
                {props.suggestions.udpDevices.map((dev) => (
                    <option key={dev.remoteIP} value={dev.remoteIP}>
                        {dev.desc}{dev.networkName ? ` · ${dev.networkName}` : ''}
                    </option>
                ))}
            </datalist>
        </Field>;
    return <>
        <Field label={'Find the UD3 by'} htmlFor={`${id}-findby`} wide>
            <ModeSwitch
                name={`${id}-findby`}
                value={udp.useDesc ? 'name' : 'ip'}
                onChange={(mode) => set({useDesc: mode === 'name'})}
                options={[
                    {hint: 'Connect to a fixed IP address.', label: 'IP address', value: 'ip'},
                    {
                        hint: 'Find the UD3 on the network by its name, even when its IP address changes.',
                        label: 'UD3 name',
                        value: 'name',
                    },
                ]}
            />
        </Field>
        {location}
        <Field
            label={'Port'}
            htmlFor={`${id}-udpport`}
            hint={`UDP port of the UD3 (default ${DEFAULT_UDP_PORT})`}
        >
            <Form.Control
                id={`${id}-udpport`}
                type={'number'}
                min={1}
                max={65535}
                value={Number.isFinite(udp.udpMinPort) ? udp.udpMinPort : ''}
                onChange={(ev) => set({udpMinPort: Number.parseInt(ev.target.value, 10)})}
            />
        </Field>
    </>;
}

const IS_WINDOWS = typeof process !== 'undefined' && process.platform === 'win32';

function formatCacheDate(iso: string) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, {dateStyle: 'medium'});
}

// While the form is open: how often a source folder is compared with what was built from it
const SIM_STATE_MS = 4000;

/** Path field with a button for the file dialog, next to the dropdown it belongs to */
function PathInput(props: {
    id: string, label: string, hint: string, value: string, placeholder: string, onChange: (value: string) => any,
    browse: () => any,
}) {
    return <div className={'tt-input-with-addon tt-sim-path'}>
        <Form.Control
            id={props.id}
            value={props.value}
            placeholder={props.placeholder}
            aria-label={props.label}
            onChange={(ev) => props.onChange(ev.target.value)}
        />
        <IconButton icon={'folder2-open'} hint={props.hint} onClick={props.browse} className={'tt-input-addon'}/>
    </div>;
}

/** Which simulator runs the coil: a UD3 release, a program of the user's own, or one built from a source folder */
function SimulatorField(props: {
    id: string, sim: SimConnectionOptions, set: (update: Partial<SimConnectionOptions>) => any,
    state: SimState, lastProgram: string,
}) {
    const {id, sim, set, state} = props;
    const fromFolder = !sim.ownProgram && sim.simSource === 'folder';
    const fromRelease = !sim.ownProgram && !fromFolder;
    const sourceFolder = fromFolder ? sim.sourceFolder.trim() : '';
    useEffect(() => {
        const request = () => processIPC.send(IPC_CONSTANTS_TO_MAIN.connect.requestSimState, sourceFolder);
        // (not for every letter of a path that is typed)
        const first = setTimeout(request, sourceFolder ? 300 : 0);
        const timer = setInterval(request, SIM_STATE_MS);
        return () => {
            clearTimeout(first);
            clearInterval(timer);
        };
    }, [sourceFolder]);
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.connect.simProgramChosen, (chosen) => {
        if (chosen.requestId === id) {
            set({program: chosen.path});
        }
    });
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.connect.simSourceChosen, (chosen) => {
        if (chosen.requestId === id) {
            set({sourceFolder: chosen.path});
        }
    });

    const newest = state.releases[0]?.version;
    const release = sim.release || newest || '';
    const listed = state.releases.find((r) => r.version === release);
    const value = sim.ownProgram ? 'program' : fromFolder ? 'folder' : 'release:' + release;
    const select = (chosen: string) => {
        if (chosen === 'program') {
            set({ownProgram: true, program: sim.program.trim() ? sim.program : props.lastProgram});
        } else if (chosen === 'folder') {
            set({ownProgram: false, simSource: 'folder',
                sourceFolder: sim.sourceFolder.trim() ? sim.sourceFolder : state.defaultFolder});
        } else {
            set({ownProgram: false, release: chosen.substring('release:'.length), simSource: 'release'});
        }
    };
    const choice: SimChoice | undefined = sourceFolder ? {folder: sourceFolder, kind: 'folder'} :
        fromRelease && release ? {kind: 'release', version: release} : undefined;
    const job = choice && state.jobs[simChoiceKey(choice)];
    const folder = sourceFolder ? state.folders[sourceFolder] : undefined;

    const notes: React.ReactNode[] = [];
    const note = (text: React.ReactNode, kind = '') =>
        notes.push(<div key={notes.length} className={'tt-field-note' + kind}>{text}</div>);
    if (job?.building) {
        notes.push(<div key={'building'} className={'tt-field-note'} role={'status'}>
            <span className={'spinner-border spinner-border-sm'}/> {job.building}
        </div>);
    } else if (job?.error) {
        notes.push(<div key={'error'} className={'tt-sim-error'} role={'alert'}>{job.error}</div>);
    }
    if (sim.ownProgram) {
        note(sim.program.trim() ? describeSimProgram(sim.program, IS_WINDOWS, sim.wslDistro) :
            'Choose the program ud3sim, built with "make" in the folder "simulator" of the UD3 source.');
    } else if (fromFolder) {
        if (folder?.problem) {
            note(folder.problem, ' tt-sim-problem');
        } else if (folder?.info && !job) {
            note(`Built${formatCacheDate(folder.info.builtAt) && ` on ${formatCacheDate(folder.info.builtAt)}`}: ` +
                `UD3 firmware ${folder.info.description}.`);
        } else if (folder && !job) {
            note('Built when you connect; the first build needs the internet.');
        } else if (!sourceFolder) {
            note('Choose the top folder of the UD3 repository.');
        }
    } else {
        const listNote = describeReleaseList(state);
        if (listNote) {
            note(listNote);
        }
        if (newest && isNewer(newest, release)) {
            note(<><Icon name={'arrow-up-circle'}/> Release {newest} is newer.</>);
        }
        if (listed && !listed.downloaded && !job) {
            note('Downloaded when you connect.');
        }
    }

    return <Field
        label={'Simulator'}
        htmlFor={`${id}-simulator`}
        hint={'The real UD3 firmware, run as a program on this PC' + (IS_WINDOWS ? ' (in WSL).' : '.')}
        wide
    >
        <div className={'tt-sim-choice'}>
            <Form.Select id={`${id}-simulator`} value={value} onChange={(ev) => select(ev.target.value)}>
                <optgroup label={'UD3 release'}>
                    {state.releases.map((r) => <option key={r.version} value={'release:' + r.version}>
                        {r.version}{r.downloaded ? ' (downloaded)' : ''}
                    </option>)}
                    {!listed && release && <option value={'release:' + release}>
                        {release}{state.loading ? '' : state.listProblem ? ' (not downloaded)' : ' (not available)'}
                    </option>}
                    {!release && <option value={'release:'} disabled>
                        {state.loading ? 'Loading the releases…' : 'No release available'}
                    </option>}
                </optgroup>
                <optgroup label={'Your own'}>
                    <option value={'program'}>Custom executable</option>
                    <option value={'folder'}>Build from source</option>
                </optgroup>
            </Form.Select>
            {sim.ownProgram && <PathInput
                id={`${id}-simprog`}
                label={'Simulator executable'}
                hint={'Choose the simulator executable'}
                value={sim.program}
                placeholder={IS_WINDOWS ? '\\\\wsl.localhost\\Ubuntu\\home\\…\\ud3sim' : '…/simulator/build/ud3sim'}
                onChange={(program) => set({program})}
                browse={() => processIPC.send(IPC_CONSTANTS_TO_MAIN.connect.chooseSimProgram,
                    {current: sim.program, requestId: id})}
            />}
            {fromFolder && <PathInput
                id={`${id}-simsource`}
                label={'UD3 source folder'}
                hint={'Choose the UD3 source folder'}
                value={sim.sourceFolder}
                placeholder={'Top folder of the UD3 repository'}
                onChange={(path) => set({sourceFolder: path})}
                browse={() => processIPC.send(IPC_CONSTANTS_TO_MAIN.connect.chooseSimSource,
                    {current: sim.sourceFolder, requestId: id})}
            />}
        </div>
        {fromFolder && <div className={'tt-sim-rebuild'}>
            <Button
                variant={folder?.changed ? 'primary' : 'outline-secondary'}
                size={'sm'}
                disabled={!folder || !!folder.problem || !!job?.building}
                onClick={() => processIPC.send(IPC_CONSTANTS_TO_MAIN.connect.buildSim, sourceFolder)}
            >
                <Icon name={'hammer'}/> {folder && !folder.info ? 'Build now' : 'Rebuild'}
            </Button>
            {folder?.changed && !job?.building && <span role={'status'}>Source changes detected</span>}
        </div>}
        {notes}
    </Field>;
}

/** Simulated Coil: which settings it starts with, behind a Fibernet or not, and which simulator runs it */
function SimFields(props: TargetFormProps) {
    const sim = props.target.simOptions;
    const set = (update: Partial<SimConnectionOptions>) => props.setTarget({
        ...props.target, simOptions: {...sim, ...update},
    });
    const id = props.idPrefix;
    useIPCListener(IPC_CONSTANTS_TO_RENDERER.connect.simConfigFileChosen, (chosen) => {
        if (chosen.requestId === id) {
            set({configFile: chosen.path});
        }
    });
    const cached = props.suggestions.cachedCoils;
    const cachedCoil = sim.cachedCoil.trim();
    // A coil whose settings are gone gets the defaults (main/connection/simulator/Simulator.ts)
    const chosen = cached?.find((coil) => coil.uid && coil.uid === sim.cachedCoilID) ??
        cached?.find((coil) => coil.key === cachedCoil);
    const source = sim.configSource === 'cached' && cached && !chosen ? 'default' : sim.configSource;
    const chooseFile = () => processIPC.send(IPC_CONSTANTS_TO_MAIN.connect.chooseSimConfigFile, id);
    const sourceNote = {
        cached: 'Starts with this coil\'s settings from its last connection; "Save to EEPROM" keeps changes until ' +
            'the simulator stops.',
        default: 'Starts with the firmware\'s default settings.',
        empty: 'Reports an EEPROM fault and stays killed until "Save to EEPROM", like a new UD3.',
        file: sim.writeBack ?
            '"Save to EEPROM" on the simulated UD3 writes the settings into this file.' :
            'The file is only read: "Save to EEPROM" keeps changes until the simulator stops.',
        small: 'Starts with the settings of a real small coil.',
    }[source];
    return <>
        <SimulatorField
            id={id}
            sim={sim}
            set={set}
            state={props.suggestions.simState}
            lastProgram={props.suggestions.lastSimProgram}
        />
        <Field
            label={'Settings'}
            htmlFor={`${id}-simconfig`}
            hint={'The settings (EEPROM) the simulated coil starts with.'}
            wide
        >
            <Form.Select
                id={`${id}-simconfig`}
                value={source === 'cached' ? 'cached:' + (chosen?.key ?? cachedCoil) : source}
                onChange={(ev) => {
                    const value = ev.target.value;
                    if (value.startsWith('cached:')) {
                        const key = value.substring('cached:'.length);
                        set({
                            cachedCoil: key, cachedCoilID: cached?.find((coil) => coil.key === key)?.uid ?? '',
                            configSource: 'cached',
                        });
                    } else {
                        set({configSource: value as SimConnectionOptions['configSource']});
                    }
                }}
            >
                <optgroup label={'Presets'}>
                    <option value={'default'}>Simulator default</option>
                    <option value={'small'}>Small coil (demo)</option>
                </optgroup>
                {(source === 'cached' || cached?.length > 0) && <optgroup label={'Like a coil you connected before'}>
                    {cached?.map((coil) => <option key={coil.key} value={'cached:' + coil.key}>
                        {coil.label}{formatCacheDate(coil.savedAt) && ` (${formatCacheDate(coil.savedAt)})`}
                    </option>)}
                    {!cached && <option value={'cached:' + cachedCoil}>{cachedCoil}</option>}
                </optgroup>}
                <optgroup label={'Other'}>
                    <option value={'file'}>Settings file…</option>
                    <option value={'empty'}>Empty EEPROM (like a new UD3)</option>
                </optgroup>
            </Form.Select>
            <div className={'tt-field-note'}>{sourceNote}</div>
        </Field>
        {sim.configSource === 'file' && <>
            <Field label={'Settings file'} htmlFor={`${id}-simfile`} wide>
                <div className={'tt-input-with-addon'}>
                    <Form.Control
                        id={`${id}-simfile`}
                        value={sim.configFile}
                        placeholder={'ud3-config.json'}
                        onChange={(ev) => set({configFile: ev.target.value})}
                    />
                    <IconButton
                        icon={'folder2-open'}
                        hint={'Choose the settings file'}
                        onClick={chooseFile}
                        className={'tt-input-addon'}
                    />
                </div>
            </Field>
            <Hint className={'tt-field-wide'} hint={'On: "Save to EEPROM" on the simulated UD3 writes into this ' +
                'file.'}>
                <Form.Check
                    type={'switch'}
                    id={`${id}-simwrite`}
                    checked={sim.writeBack}
                    onChange={(ev) => set({writeBack: ev.target.checked})}
                    label={'Save EEPROM changes into the file'}
                />
            </Hint>
        </>}
        <Hint
            className={'tt-field-wide'}
            hint={'On: the simulated coil gets a link as slow as a real Fibernet.'}
        >
            <Form.Check
                type={'switch'}
                id={`${id}-simfibernet`}
                checked={props.target.type === UD3ConnectionType.sim_fibernet}
                onChange={(ev) => props.setTarget({
                    ...props.target,
                    type: ev.target.checked ? UD3ConnectionType.sim_fibernet : UD3ConnectionType.sim_min,
                })}
                label={'Behind a simulated Fibernet (slow link)'}
            />
        </Hint>
    </>;
}

/** Settings for connecting to one coil: connection type and where to find the coil */
export function TargetForm(props: TargetFormProps) {
    const [browserOpen, setBrowserOpen] = useState(false);
    const isUDP = props.target.type === UD3ConnectionType.udp_min;
    const isSim = isSimulatorType(props.target.type);
    const fields = isSim ? <SimFields {...props}/> : isUDP ?
        <UDPFields {...props} openBrowser={() => setBrowserOpen(true)}/> :
        <SerialFields {...props} openBrowser={() => setBrowserOpen(true)}/>;
    const browser = isSim ? undefined : isUDP ?
        <ConnectedDevices
            title={'UD3s found on the network'}
            emptyText={'No UD3 found: check that it is powered and on the same network as this computer.'}
            columnTitles={['Name', 'IP address', 'Found on']}
            rows={props.suggestions.udpDevices.map((dev) => ({
                columns: [
                    dev.desc || '(no name)',
                    dev.remoteIP,
                    dev.networkName ?
                        `${dev.networkName} (${dev.localAddress})` +
                        (dev.otherSubnet ? " · not in this card's network" : '') :
                        '',
                ],
                key: dev.remoteIP,
                select: () => props.setTarget({
                    ...props.target,
                    udpOptions: {...props.target.udpOptions, remoteDesc: dev.desc || '', remoteIP: dev.remoteIP},
                }),
            }))}
            shown={browserOpen}
            close={() => setBrowserOpen(false)}
        /> :
        <ConnectedDevices
            title={'Serial ports on this computer'}
            emptyText={'No serial ports found: check the USB cable and the adapter\'s driver.'}
            columnTitles={['Port', 'Manufacturer', 'Vendor ID', 'Product ID']}
            rows={props.suggestions.serialPorts.map((port) => ({
                columns: [port.path, port.manufacturer || '', port.vendorID || '', port.productID || ''],
                key: port.path,
                select: () => props.setTarget({
                    ...props.target,
                    serialOptions: {
                        ...props.target.serialOptions,
                        autoProductID: port.productID || props.target.serialOptions.autoProductID,
                        autoVendorID: port.vendorID || props.target.serialOptions.autoVendorID,
                        serialPort: port.path,
                    },
                }),
            }))}
            shown={browserOpen}
            close={() => setBrowserOpen(false)}
        />;
    return <div className={'tt-target-form'}>
        <Field
            label={'Connection'}
            htmlFor={`${props.idPrefix}-type`}
            hint={getConnectionTypeInfo(props.target.type).hint}
            wide
        >
            <ConnectionTypeSelector
                type={props.target.type}
                setType={(type) => props.setTarget({...props.target, type})}
                simNeedsWSL={props.suggestions.simNeedsWSL}
                showWSLHelp={props.suggestions.showWSLHelp}
            />
            {getConnectionTypeInfo(props.target.type).deprecated && <span className={'tt-coil-problem'}>
                <Icon name={'exclamation-triangle'}/> {getConnectionTypeInfo(props.target.type).hint}
            </span>}
        </Field>
        {fields}
        {browser}
    </div>;
}
