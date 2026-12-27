import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Dropdown} from "react-bootstrap";
import {UD3ConfigType} from "../../../common/IPCConstantsToRenderer";
import {
    ALL_SETTING_SECTIONS, compareSettingNames, groupSettings, SettingInfo, SettingSection, settingSection,
    UD3_SETTING_LABELS,
} from "../../../common/UD3SettingGroups";
import {downloadJSON, uploadFile} from "../../FileHelper";
import {TTDropdown} from "../../TTDropdown";
import {Hint, Icon, useStoredState} from "../../TTWidgets";
import {CoilInfo, coilName, isConnected} from "../CoilModel";
import {BreakerEditor} from "./BreakerEditor";
import {DutyCompressorEditor} from "./DutyCompressorEditor";
import {EditorProps} from "./EditorParts";
import {LimitsEditor} from "./LimitsEditor";
import {SoftStartEditor} from "./SoftStartEditor";
import {
    BOARD_REVISION_SETTING, CoilSettingsState, sameValue, SettingOption, settingStep, SettingsStore, useCoilSettings,
    valueProblem,
} from "./SettingsStore";
import {StereoEditor} from "./StereoEditor";

/*
 * Coil tab "Settings": every setting the UD3 reports, in sections by function (common/UD3SettingGroups.ts). The
 * sections are an overview of tiles; one is open at a time. Some sections start with a visual editor that edits the
 * same pending values as the rows below it. Nothing is sent before "Send": a "set" of many settings halts the coil for a moment.
 */

// Sections with a visual editor above their rows
const VISUAL_EDITORS: {[sectionId: string]: (props: EditorProps) => React.JSX.Element | null} = {
    compressor: DutyCompressorEditor,
    grid: BreakerEditor,
    // The pulse limits, then the soft start (each only if the UD3 has its settings)
    limits: (props) => <><LimitsEditor {...props}/><SoftStartEditor {...props}/></>,
    stereo: StereoEditor,
};

// Below this height of the scrolling area the toolbar is not kept in view
const SHORT_HEIGHT = 380;
// This much of a section's panel shows below its tile when it opens
const PANEL_IN_VIEW = 220;

/*
 * Overview: the sections are tiles of one size in a grid, in list order, row by row; how many columns follows the
 * width of the tab (styles: .tt-set-tiles). Nothing but the open tile's panel ever changes its place: one section is
 * open at a time, as a panel as wide as the tab right below the row of its tile.
 */
const TILE_GAP = 12;
const TILE_MIN_WIDTH = 250;
const MAX_TILE_COLUMNS = 7;

function tileColumns(width: number) {
    return Math.max(1, Math.min(MAX_TILE_COLUMNS, Math.floor((width + TILE_GAP) / (TILE_MIN_WIDTH + TILE_GAP))));
}

interface SectionContent {
    section: SettingSection;
    options: SettingOption[];
    // The section shows the board revision as the board reports it (not a setting to change)
    boardRevision?: number;
}

/**
 * The settings by section. A board that reports its revision itself has it shown in "Hardware" as a fact; the setting
 * hw_rev, where the UD3 still lists it, is not offered.
 */
function sectionsOf(options: SettingOption[], boardRevision: number | undefined): SectionContent[] {
    const editable = boardRevision === undefined ? options : options.filter((o) => o.name !== BOARD_REVISION_SETTING);
    const revisionSection = settingSection(BOARD_REVISION_SETTING);
    return ALL_SETTING_SECTIONS.map((section) => ({
        boardRevision: section === revisionSection ? boardRevision : undefined,
        options: editable.filter((o) => settingSection(o.name) === section)
            .sort((a, b) => compareSettingNames(section, a.name, b.name)),
        section,
    })).filter((content) => content.options.length > 0 || content.boardRevision !== undefined);
}

function revisionName(revision: number) {
    return UD3_SETTING_LABELS[BOARD_REVISION_SETTING].choices.find((c) => c.value === revision)?.label ??
        `${revision} (not known to Teslaterm)`;
}

const BOARD_REVISION_WORDS = ['board revision', BOARD_REVISION_SETTING, 'hardware revision'];

/**
 * The revision the board reports, as a line that can't be changed. Teslaterm never writes hw_rev for such a board:
 * current firmware takes the board's own revision at every start. Older firmware may still list the setting with
 * another value; that is only mentioned.
 */
function BoardRevisionRow(props: {revision: number, state: CoilSettingsState}) {
    const {revision, state} = props;
    const stored = state.options?.find((o) => o.name === BOARD_REVISION_SETTING);
    const differs = stored !== undefined && Number(stored.current) !== revision;
    return <div className={'tt-set-row'}>
        <div className={'tt-set-row-text'}>
            <Hint placement={'top-start'} hint={'The board tells the UD3 its revision itself (through pins that are ' +
                'wired differently on each revision), so it is not a setting: choosing another one would make the ' +
                'UD3 drive the board the wrong way (gate drive voltage setting, analog inputs).'}>
                <span className={'tt-set-label'}>
                    Board revision<span className={'tt-set-raw'}>{BOARD_REVISION_SETTING}</span>
                </span>
            </Hint>
            <div className={'tt-set-help'}>Reported by the board, cannot be changed</div>
            {differs && <div className={'tt-set-help'}>
                The value stored in this UD3 is “{revisionName(Number(stored.current))}”. Current UD3 firmware
                corrects this by itself at every start.
            </div>}
        </div>
        <div className={'tt-set-row-field'}>
            <div className={'tt-set-field tt-set-fixed'}><Icon name={'lock'}/> {revisionName(revision)}</div>
        </div>
    </div>;
}

function matches(option: SettingOption, needle: string) {
    const info = UD3_SETTING_LABELS[option.name];
    return [option.name, option.help, info?.label, info?.hint]
        .some((text) => text?.toLowerCase().includes(needle));
}

function isSwitch(option: SettingOption, info: SettingInfo | undefined) {
    return info?.kind === 'switch' && Number(option.min) === 0 && Number(option.max) === 1;
}

function rangeText(option: SettingOption, info: SettingInfo | undefined) {
    if (option.type === UD3ConfigType.TYPE_STRING || option.min === undefined || option.max === undefined) {
        return undefined;
    }
    return `${option.min} to ${option.max}${info?.unit ? ' ' + info.unit : ''}`;
}

function SettingRow(props: {option: SettingOption, store: SettingsStore, value: string, idPrefix: string}) {
    const {option, store, value} = props;
    const info = UD3_SETTING_LABELS[option.name];
    const changed = !sameValue(value, option.current);
    const problem = changed ? valueProblem(option, value) : undefined;
    const id = props.idPrefix + option.name;
    const asSwitch = isSwitch(option, info);
    const range = rangeText(option, info);
    const choices = info?.choices && option.type !== UD3ConfigType.TYPE_STRING ? info.choices : undefined;
    const shownOld = () => {
        if (asSwitch) {
            return Number.parseFloat(option.current) !== 0 ? 'On' : 'Off';
        }
        return choices?.find((c) => c.value === Number(option.current))?.label ?? option.current;
    };
    const field = (() => {
        if (asSwitch) {
            const on = Number.parseFloat(value) !== 0;
            return <label className={'form-check form-switch tt-set-switch'}>
                <input id={id} type={'checkbox'} className={'form-check-input'} checked={on}
                    onChange={(ev) => store.edit(option.name, ev.target.checked ? '1' : '0')}/>
                <span className={'form-check-label'}>{on ? 'On' : 'Off'}</span>
            </label>;
        } else if (choices) {
            const known = choices.some((c) => c.value === Number(value));
            return <select id={id} className={'form-select form-select-sm tt-set-select' + (changed ? ' tt-set-dirty' : '')}
                value={known ? String(Number(value)) : value}
                onChange={(ev) => store.edit(option.name, ev.target.value)}>
                {choices.map((c) => <option key={c.value} value={String(c.value)}>{c.label} ({c.value})</option>)}
                {!known && <option value={value}>{value} (not known to Teslaterm)</option>}
            </select>;
        }
        const text = option.type === UD3ConfigType.TYPE_STRING;
        return <>
            <input
                id={id}
                className={'form-control form-control-sm tt-set-input' + (text ? ' tt-set-input-text' : '') +
                    (changed ? ' tt-set-dirty' : '') + (problem ? ' is-invalid' : '')}
                type={text ? 'text' : 'number'}
                step={settingStep(option)}
                min={option.min}
                max={option.max}
                value={value}
                onChange={(ev) => store.edit(option.name, ev.target.value)}
            />
            {info?.unit && <span className={'tt-set-unit'}>{info.unit}</span>}
        </>;
    })();
    const hint = <>
        {info ? info.hint : 'Teslaterm has no explanation for this setting yet; the text below is the UD3\'s own.'}
        <br/>
        {option.local ? 'Kept by Teslaterm for this coil, not a setting of this UD3.' :
            <>UD3 setting <b>{option.name}</b>: “{option.help}”</>}
        {asSwitch && <><br/>Off = 0, On = 1</>}
        {range && !asSwitch && <><br/>Allowed: {range}</>}
    </>;
    return <div className={'tt-set-row' + (changed ? ' tt-set-row-changed' : '')}>
        <div className={'tt-set-row-text'}>
            <Hint hint={hint} placement={'top-start'}>
                <label className={'tt-set-label'} htmlFor={id}>
                    {info?.label ?? option.name}
                    {(info || option.local) && <span className={'tt-set-raw'}>
                        {option.local ? 'Teslaterm' : option.name}
                    </span>}
                </label>
            </Hint>
            <div className={'tt-set-help'}>{option.help}</div>
        </div>
        <div className={'tt-set-row-field'}>
            <div className={'tt-set-field'}>{field}</div>
            {problem ? <div className={'tt-set-problem'}>{problem}</div> :
                changed ? <div className={'tt-set-was'}>
                    <Hint hint={'Changed here, not sent to the UD3 yet. Click to go back to the UD3\'s value.'}>
                        <button type={'button'} className={'tt-set-revert'} onClick={() => store.discard([option.name])}>
                            <Icon name={'arrow-counterclockwise'}/> was {shownOld()}
                        </button>
                    </Hint>
                </div> :
                    range && !asSwitch && !choices && <div className={'tt-set-range'}>{range}</div>}
        </div>
    </div>;
}

function settingCount(count: number) {
    return `${count} setting${count === 1 ? '' : 's'}`;
}

interface FoundSection {
    content: SectionContent;
    // The rows to show (all, or the ones the search found)
    shown: SettingOption[];
    // The board revision line belongs to what is shown
    showBoardRevision: boolean;
}

/** A section in the overview: always the same size and place, whatever is open */
function SectionTile(props: {content: SectionContent, open: boolean, toggle: () => any, store: SettingsStore, panelId: string}) {
    const {section, options} = props.content;
    const changed = props.store.changedNames(options.map((o) => o.name)).length;
    return <Hint hint={section.description} className={'tt-set-tile-slot'}>
        <button type={'button'} data-section={section.id} aria-expanded={props.open} aria-controls={props.panelId}
            className={'tt-set-tile' + (props.open ? ' tt-set-tile-open' : '') + (changed > 0 ? ' tt-set-tile-changed' : '')}
            onClick={props.toggle}>
            <span className={'tt-set-head-icon'}><Icon name={section.icon}/></span>
            <span className={'tt-set-tile-text'}>
                <span className={'tt-set-title'}>{section.title}</span>
                <span className={'tt-set-description'}>{section.description}</span>
            </span>
            <span className={'tt-set-tile-foot'}>
                <span className={'tt-set-count'}>{settingCount(options.length)}</span>
                {changed > 0 && <span className={'tt-set-badge'}>{changed} not sent</span>}
                <Icon name={props.open ? 'chevron-up' : 'chevron-down'} className={'tt-set-chevron'}/>
            </span>
        </button>
    </Hint>;
}

/** The settings of a section: its visual editors, then its settings in boxes of settings that belong together */
function SectionBody(props: {
    found: FoundSection,
    state: CoilSettingsState,
    store: SettingsStore,
    editor?: React.ReactNode,
    idPrefix: string,
}) {
    const {content, shown, showBoardRevision} = props.found;
    return <div className={'tt-set-body'}>
        {props.editor && <div className={'tt-set-editors'}>{props.editor}</div>}
        <div className={'tt-set-groups'}>
            {groupSettings(content.section, shown).map((group, i) => {
                const revision = i === 0 && showBoardRevision && content.boardRevision !== undefined;
                // A section without sub-groups is one box as wide as the panel, its settings in columns
                return <div className={'tt-set-box' + (group.title ? '' : ' tt-set-box-all')} key={group.title ?? ''}>
                    {group.title && <h4 className={'tt-set-group-title'}>{group.title}</h4>}
                    <div className={'tt-set-rows'}>
                        {revision && <BoardRevisionRow revision={content.boardRevision} state={props.state}/>}
                        {group.settings.map((option) => <SettingRow
                            key={option.name}
                            option={option}
                            store={props.store}
                            value={props.state.edits[option.name] ?? option.current}
                            idPrefix={props.idPrefix}
                        />)}
                    </div>
                </div>;
            })}
        </div>
    </div>;
}

/** What a search found in one section: a panel as wide as the tab, with the section's name on top */
function SearchResult(props: {found: FoundSection, state: CoilSettingsState, store: SettingsStore, idPrefix: string}) {
    const {content, shown} = props.found;
    const {section} = content;
    const changed = props.store.changedNames(content.options.map((o) => o.name)).length;
    return <section className={'tt-set-panel tt-set-result'}>
        <h3 className={'tt-set-result-head'}>
            <span className={'tt-set-head-icon'}><Icon name={section.icon}/></span>
            <span className={'tt-set-title'}>{section.title}</span>
            <span className={'tt-set-count'}>
                {shown.length !== content.options.length ? `${shown.length} of ` : ''}{settingCount(content.options.length)}
            </span>
            {changed > 0 && <span className={'tt-set-badge'}>{changed} not sent</span>}
        </h3>
        <SectionBody found={props.found} state={props.state} store={props.store} idPrefix={props.idPrefix}/>
    </section>;
}

export interface SettingsTabProps {
    coil: CoilInfo;
    // The coil tab is the one shown
    visible: boolean;
    // Settings of the UD3 itself were sent; saved: also saved to its EEPROM
    onSent: (saved: boolean) => any;
    // Opens the setup assistant (step by step through the important settings)
    openAssistant: () => any;
}

export function SettingsTab(props: SettingsTabProps) {
    const {coil} = props;
    const connected = isConnected(coil);
    const [state, store] = useCoilSettings(coil.id);
    const [search, setSearch] = useState('');
    // The one open section; none when the tab is first shown
    const [openId, setOpenId] = useState<string>();
    const [columns, setColumns] = useState(1);
    const [visual, setVisual] = useStoredState('tt-settings-visual', true);
    // Something an import left out, until it is closed
    const [importNote, setImportNote] = useState<string>();
    useEffect(() => {
        if (props.visible && connected) {
            store.request();
        }
    }, [props.visible, connected]);
    const root = useRef<HTMLDivElement>(null);
    const toolbar = useRef<HTMLDivElement>(null);
    const loaded = state.options !== undefined && connected;
    useEffect(() => {
        if (!toolbar.current) {
            return;
        }
        // The part of the window that scrolls (the coil tab); with little height (small window, tall faders) the
        // toolbar scrolls away with the list, so the settings keep some room
        const scroller = root.current.closest('.tt-tab-content');
        const measure = () => {
            const short = scroller !== null && scroller.clientHeight < SHORT_HEIGHT;
            root.current?.classList.toggle('tt-set-short', short);
            root.current?.style.setProperty('--tt-set-toolbar-height', short ? '0px' : `${toolbar.current.offsetHeight}px`);
            // The number of columns of tiles follows the width of the list
            const list = root.current?.querySelector('.tt-set-list');
            if (list) {
                setColumns(tileColumns(list.clientWidth));
            }
        };
        const observer = new ResizeObserver(measure);
        observer.observe(toolbar.current);
        if (scroller) {
            observer.observe(scroller);
        }
        measure();
        return () => observer.disconnect();
    }, [loaded]);
    // Opening or closing a section moves what is below the open panel. The tile that was clicked stays where it is
    // on the screen; only if nothing of its panel would be in view, the tile moves up to the top.
    const anchor = useRef<{id: string, top: number}>(undefined);
    const tileOf = (id: string) => root.current?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    const toggle = (id: string) => {
        anchor.current = {id, top: tileOf(id)?.getBoundingClientRect().top ?? 0};
        setOpenId(openId === id ? undefined : id);
    };
    useLayoutEffect(() => {
        const {id, top} = anchor.current ?? {};
        anchor.current = undefined;
        const tile = id && tileOf(id);
        const scroller = root.current?.closest('.tt-tab-content');
        if (!tile || !scroller) {
            return;
        }
        scroller.scrollTop += tile.getBoundingClientRect().top - top;
        if (openId === id && tile.getBoundingClientRect().bottom + PANEL_IN_VIEW > scroller.getBoundingClientRect().bottom) {
            tile.scrollIntoView({block: 'start'});
        }
    }, [openId]);
    if (!connected) {
        return <div className={'tt-empty-note'}>Connect to {coilName(coil)} to see and change its settings.</div>;
    }
    if (!state.options) {
        return <div className={'tt-empty-note'}>Reading the settings of the UD3…</div>;
    }
    const sections = sectionsOf(state.options, state.boardRevision);
    const needle = search.trim().toLowerCase();
    const found = sections.map((content) => {
        const wholeSection = [content.section.title, content.section.description]
            .some((text) => text.toLowerCase().includes(needle));
        const all = !needle || wholeSection;
        return {
            content,
            showBoardRevision: content.boardRevision !== undefined &&
                (all || BOARD_REVISION_WORDS.some((words) => words.includes(needle))),
            shown: all ? content.options : content.options.filter((o) => matches(o, needle)),
        };
    }).filter((entry) => entry.shown.length > 0 || entry.showBoardRevision);
    const changed = store.changedNames();
    const invalid = changed.filter((name) =>
        valueProblem(state.options.find((o) => o.name === name), state.edits[name]) !== undefined);
    const sent = (ud3: boolean, saved: boolean) => {
        if (saved || ud3) {
            props.onSent(saved);
        }
    };
    const editorProps: EditorProps = {
        coilKey: coil.name || `coil ${coil.index + 1}`,
        onSent: () => sent(true, false),
        state,
        store,
    };
    const exportJSON = () => {
        const json: {[name: string]: string} = {};
        for (const option of state.options) {
            if (!option.local) {
                json[option.name] = state.edits[option.name] ?? option.current;
            }
        }
        downloadJSON(json, 'ud3-config.json');
    };
    const importJSON = async () => {
        const file = await uploadFile(['.json']);
        if (!file) {
            return;
        }
        try {
            const data = JSON.parse(file.content);
            // A board that reports its revision keeps it, whatever the file says (the store leaves it out)
            const fileRevision = data[BOARD_REVISION_SETTING];
            setImportNote(state.boardRevision !== undefined && fileRevision !== undefined &&
                Number(fileRevision) !== state.boardRevision ?
                `The file's board revision (${revisionName(Number(fileRevision))}) was left out: this board reports ` +
                `its own (${revisionName(state.boardRevision)}).` : undefined);
            store.editAll(Object.fromEntries(state.options
                .filter((o) => !o.local && data[o.name] !== undefined && !sameValue(String(data[o.name]), o.current))
                .map((o) => [o.name, String(data[o.name])])));
        } catch (e) {
            console.log('Failed to load data: ', e);
        }
    };
    const idPrefix = `tt-set-${coil.id}-`;
    const panelId = `${idPrefix}panel`;
    // The open section's panel comes after the last tile of the row its tile is in
    const openIndex = found.findIndex((entry) => entry.content.section.id === openId);
    const opened = found[openIndex];
    const panelAfter = opened ? Math.min(found.length, (Math.floor(openIndex / columns) + 1) * columns) - 1 : -1;
    const OpenEditor = opened && VISUAL_EDITORS[opened.content.section.id];
    const unsentText = `${changed.length} change${changed.length === 1 ? '' : 's'} not sent to the UD3 yet`;
    // During a tuning sweep the UD3 holds temporary values in some settings: it takes none and can't save
    const statusText = state.sweepRunning ?
        (changed.length === 0 ? 'A tuning sweep is running: settings can be sent when it has ended' :
            `${unsentText}: they can be sent when the tuning sweep has ended`) :
        state.sending ? 'Sending…' : changed.length === 0 ? 'No changes to send' : unsentText;
    const sendDisabled = changed.length === 0 || invalid.length > 0 || state.sending || state.sweepRunning;
    const sweepHint = 'A tuning sweep is running (Tune tab). The UD3 takes no settings until it has ended; your ' +
        'changes stay here.';
    return <div className={'tt-set'} ref={root}>
        <div className={'tt-set-toolbar'} ref={toolbar}>
            <div className={'tt-set-search'}>
                <Icon name={'search'}/>
                <input
                    type={'search'}
                    className={'form-control form-control-sm'}
                    placeholder={'Find a setting by name or description…'}
                    aria-label={'Find a setting'}
                    value={search}
                    onChange={(ev) => setSearch(ev.target.value)}
                />
            </div>
            <Hint hint={'Some sections (limits, duty compressor, mains breaker, stereo) start with a picture and ' +
                'sliders for their settings. Switch this off to see only the plain list; every setting is in the ' +
                'list too.'}>
                <label className={'form-check form-switch tt-set-visual-toggle'}>
                    <input type={'checkbox'} className={'form-check-input'} checked={visual}
                        onChange={(ev) => setVisual(ev.target.checked)}/>
                    <span className={'form-check-label'}>Show visual editors</span>
                </label>
            </Hint>
            <span className={'tt-spacer'}/>
            <Hint hint={'Read the settings from the UD3 again. Changes you have not sent stay.'}>
                <button type={'button'} className={'tt-chip-btn'} aria-label={'Read again'} onClick={() => store.request()}>
                    <Icon name={'arrow-clockwise'}/>
                </button>
            </Hint>
            <TTDropdown title={<><Icon name={'three-dots'}/> More</>} ariaLabel={'More'} variant={'outline-secondary'}
                className={'tt-set-more'} menuMinWidth={250}>
                <Dropdown.Item as={'button'} onClick={props.openAssistant}
                    title={'Goes through the settings a coil needs step by step, with explanations'}>
                    <Icon name={'magic'}/> Setup assistant…
                </Dropdown.Item>
                <Dropdown.Divider/>
                <Dropdown.Item as={'button'} onClick={exportJSON}
                    title={'Saves all settings as shown here (with changes not sent yet) in a file'}>
                    <Icon name={'box-arrow-up'}/> Export to a file…
                </Dropdown.Item>
                <Dropdown.Item as={'button'} onClick={importJSON}
                    title={'Loads settings from an exported file. They show as changes here and are not sent ' +
                        'before you press Send'}>
                    <Icon name={'box-arrow-in-down'}/> Import from a file…
                </Dropdown.Item>
            </TTDropdown>
        </div>
        <div className={'tt-set-list'}>
            {importNote && <div className={'tt-set-note'} role={'status'}>
                <Icon name={'info-circle'}/> <span>{importNote}</span>
                <button type={'button'} className={'tt-icon-btn'} aria-label={'Close'}
                    onClick={() => setImportNote(undefined)}><Icon name={'x-lg'}/></button>
            </div>}
            {found.length === 0 && <div className={'tt-empty-note'}>No setting matches “{search}”.</div>}
            {needle ? found.map((entry) => <SearchResult key={entry.content.section.id} found={entry} state={state}
                store={store} idPrefix={idPrefix}/>) :
                <div className={'tt-set-tiles'} style={{'--tt-set-columns': columns} as React.CSSProperties}>
                    {found.map((entry, i) => {
                        const {section} = entry.content;
                        return <React.Fragment key={section.id}>
                            <SectionTile content={entry.content} open={section.id === openId} store={store}
                                toggle={() => toggle(section.id)} panelId={panelId}/>
                            {i === panelAfter && <section className={'tt-set-panel'} id={panelId}
                                aria-label={opened.content.section.title}>
                                <div className={'tt-set-panel-head'}>
                                    <span className={'tt-set-description'}>{opened.content.section.description}</span>
                                    <Hint hint={'Close this section. Changes you have not sent stay.'}>
                                        <button type={'button'} className={'tt-icon-btn'} aria-label={'Close'}
                                            onClick={() => toggle(openId)}><Icon name={'x-lg'}/></button>
                                    </Hint>
                                </div>
                                <SectionBody found={opened} state={state} store={store} idPrefix={idPrefix}
                                    editor={visual && OpenEditor ? <OpenEditor {...editorProps}/> : undefined}/>
                            </section>}
                        </React.Fragment>;
                    })}
                </div>}
        </div>
        <div className={'tt-set-actions' + (changed.length > 0 ? ' tt-set-actions-dirty' : '')}>
            <span className={'tt-set-status'} role={'status'} title={statusText}>
                {changed.length > 0 && !state.sending && <span className={'tt-dirty-dot'}/>}
                <span className={'tt-set-status-text'}>
                    {invalid.length > 0 && <span className={'tt-set-problem'}>
                        {invalid.length === 1 ? 'One value is' : `${invalid.length} values are`} not allowed (marked
                        red) ·{' '}
                    </span>}
                    {statusText}
                </span>
            </span>
            <Hint hint={'Drop all changes that were not sent: the list shows the UD3\'s values again'}>
                <button type={'button'} className={'btn btn-outline-secondary btn-sm'}
                    disabled={changed.length === 0 || state.sending} onClick={() => store.discard()}>
                    Discard
                </button>
            </Hint>
            <Hint hint={state.sweepRunning ? sweepHint : 'Send the changes to the UD3. It uses them at once, but ' +
                'forgets them when it is switched off, until they are saved to its EEPROM ("Save to EEPROM" above). ' +
                'Some settings halt the coil for a moment when they are sent.'}>
                <button type={'button'} className={'btn btn-outline-secondary btn-sm'} disabled={sendDisabled}
                    onClick={() => sent(store.send(false), false)}>
                    <Icon name={'upload'}/> Send to the UD3
                </button>
            </Hint>
            <Hint hint={state.sweepRunning ? sweepHint : 'Send the changes and store all settings permanently in ' +
                'the UD3 (EEPROM), so they are still there after it was switched off'}>
                <button type={'button'} className={'btn btn-primary btn-sm'} disabled={sendDisabled}
                    onClick={() => sent(store.send(true), true)}>
                    <Icon name={'save'}/> Send and save to EEPROM
                </button>
            </Hint>
        </div>
    </div>;
}
