import React, {useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {MediaFileType} from "../../../common/MediaTypes";
import {DEFAULT_VOLUME, EndOfSongMode, TrackInfo} from "../../../common/MixerTypes";
import {UIConfigContext} from "../../Contexts";
import {FileUploadIPC} from "../../ipc/FileUpload";
import {Hint, Icon, ResizeHandle, useConfirm, useStoredState} from "../../TTWidgets";
import {actions} from "../Actions";
import {coilColor, coilName, coilShort} from "../CoilModel";
import {isKeyboardClick} from "../Controls";
import {twinHost} from "../../preview/TwinHost";
import {MediaState} from "../../../common/IPCConstantsToRenderer";
import {barAt, bpmAt, programChangeAt, SongTimeline} from "../../../common/SongTimeline";
import {
    controllerLabel, controllerText, GLIDE_CC, hasControllerBar, PAN_CC, VOLUME_CC,
} from "../../../common/ControllerNames";
import {formatGlide} from "../../../common/Glide";
import {
    MidiFileTools,
    PresetOffer,
    SharedChannelsOffer,
    sendMidiEdit,
    trackGlideMax,
    TrackMenuPosition,
    TrackToolsMenu,
    useMidiEditHotkeys,
    useMidiEditState,
} from "./TrackTools";
import {formatTime, isPaused, isPlaying, positionNow, ScreenModel, useTicker} from "../ScreenModel";
import {SeekBar} from "./SeekBar";
import {
    BarRuler, clampWindow, ControllerBar, ControllerDrawLane, CueLine, NoiseLane, NoteLane, PanBar, Playhead,
    referenceLengthMs, TrackViewWindow, wholeSongWindow, ZoomBar, zoomWindow,
} from "./TrackView";
import {isTyping} from "../MainScreen";
import {setSurfaceScrubStep, useSurfaceScroll, useSurfaceZoom} from "../SurfaceBridge";
import {LiveInputBar} from "./LivePanel";
import {isShortcut, shortcutText} from "../Shortcuts";

/** Track mute/solo, kept in the UI; the effective mute is sent to the mixer */
export interface TrackUIState {
    muted: boolean;
    solo: boolean;
}

/** "Normalize active tracks": what it would do now, or why it does nothing */
export interface NormalizePlan {
    // The track volumes to set (only those that change)
    changes: {id: TrackInfo['id'], volumePercent: number}[];
    // Why there is nothing to do, else undefined
    reason?: string;
}

/**
 * Scales (multiplies, never shifts) the track volumes of the tracks that play now: not muted, and only the soloed ones
 * if any track is soloed. The loudest of them that has notes goes to 100 %, the others keep their ratio to it (rounded
 * to whole percent). Muted and not soloed tracks keep their volumes, so does the track volume per coil.
 */
export function planNormalize(model: ScreenModel, trackUI: Map<string, TrackUIState>): NormalizePlan {
    const anySolo = [...trackUI.values()].some((t) => t.solo);
    const active = model.mixer.tracks.filter((track) => {
        const ui = trackUI.get(String(track.id));
        // The SID noise "channel" isn't a track of its own
        return track.id !== 'sidSpecial' && !ui?.muted && (!anySolo || ui?.solo);
    });
    // Until the notes are known (SID preview still running), every active track counts
    const notes = model.timeline?.notes;
    const playing = notes ? active.filter((t) => typeof t.id === 'number' && (notes[t.id]?.length ?? 0) > 0) : active;
    if (playing.length === 0) {
        return {changes: [], reason: 'No active track with notes.'};
    }
    const loudest = Math.max(...playing.map((t) => t.volume.volumePercent));
    if (loudest >= 99.5) {
        return {changes: [], reason: 'The loudest active track is already at 100 %.'};
    } else if (loudest <= 0) {
        return {changes: [], reason: 'The active tracks are all at 0 %.'};
    }
    const factor = 100 / loudest;
    const changes: NormalizePlan['changes'] = [];
    for (const track of active) {
        // A track without notes louder than the loudest one with notes: it stops at 100 %
        const volumePercent = Math.min(100, Math.round(track.volume.volumePercent * factor));
        if (volumePercent !== track.volume.volumePercent) {
            changes.push({id: track.id, volumePercent});
        }
    }
    return {changes};
}

/** Applies a plan like moving the track volume knobs by hand (saved with the song, sent to the coils at once) */
export function runNormalize(plan: NormalizePlan) {
    for (const change of plan.changes) {
        actions.setVolume({channel: change.id}, {volumePercent: change.volumePercent});
    }
}

export const NORMALIZE_HINT = 'Scales the active tracks so the loudest is at 100 %.';

export interface MusicPanelProps {
    model: ScreenModel;
    trackUI: Map<string, TrackUIState>;
    setTrackUI: (track: string, patch: Partial<TrackUIState>) => any;
    openVMSEditor: () => any;
}

const NARROW_WIDTH = 1200;

function useWindowWidth() {
    const [width, setWidth] = useState(window.innerWidth);
    useEffect(() => {
        const onResize = () => setWidth(window.innerWidth);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    return width;
}

export function useFilePicker(): [React.ReactNode, () => any] {
    const input = useRef<HTMLInputElement>(null);
    const element = <input
        ref={input}
        type={'file'}
        multiple
        accept={'.mid,.midi,.sid,.dmp,.zip'}
        style={{display: 'none'}}
        onChange={(ev) => {
            const files = Array.from(ev.target.files || []);
            ev.target.value = '';
            if (files.length > 0) {
                FileUploadIPC.uploadFiles(files).catch((e) => console.error('Opening files', e));
            }
        }}
    />;
    return [element, () => input.current?.click()];
}

function songType(name: string) {
    const lower = name.toLowerCase();
    return lower.endsWith('.sid') || lower.endsWith('.dmp') ? 'SID' : 'MIDI';
}

export interface PlaylistLayout {
    // Shown next to the songs (pinned) or over them, opened from the List button
    pinned: boolean;
    // Pinning is only possible if the window is wide enough
    canPin: boolean;
    setPinned: (pinned: boolean) => any;
    width: number;
    setWidth: (width: number) => any;
}

export const PLAYLIST_WIDTH = 260;

interface SongDrag {
    from: number;
    to: number;
    startY: number;
    dy: number;
    // Height of a row incl. the gap to the next one
    pitch: number;
    // Moved far enough to be a drag (not a click / double-click)
    active: boolean;
    // Released, waiting for the reordered list from the main process
    settling?: boolean;
}

/**
 * A song name cut to the space it has: the full name as a hint, and it scrolls through slowly while the pointer is on
 * it (and back), so long names can be read.
 */
export function SongName(props: {name: string, className?: string, hint?: string}) {
    const outer = useRef<HTMLSpanElement>(null);
    const [shift, setShift] = useState(0);
    const measure = () => {
        const el = outer.current;
        setShift(el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0);
    };
    const style = shift > 0 ? {
        '--tt-marquee-shift': `-${shift}px`,
        // About 40 px per second, plus the pauses at both ends
        animationDuration: `${(2.5 + shift / 40).toFixed(1)}s`,
    } as React.CSSProperties : undefined;
    // The size class goes on the hint's wrapper (the flex item); the marquee fills it
    return <Hint hint={props.hint ?? props.name} className={props.className}>
        <span
            ref={outer}
            className={'tt-marquee'}
            onMouseEnter={measure}
            onMouseLeave={() => setShift(0)}
        >
            <span className={shift > 0 ? 'tt-marquee-run' : undefined} style={style}>{props.name}</span>
        </span>
    </Hint>;
}

export function Playlist(props: {model: ScreenModel, openFiles: () => any, overlay?: boolean, layout?: PlaylistLayout}) {
    const {songs} = props.model;
    const {layout} = props;
    const [confirmDialog, ask] = useConfirm();
    const clearAll = async () => {
        const ok = await ask({
            body: <>
                <p>Remove all {songs.songs.length} songs from the playlist
                    {isPlaying(props.model.media) ? ' and stop the one playing' : ''}?</p>
                <p className={'tt-note'}>Their settings are kept for when you add them again.</p>
            </>,
            confirmLabel: 'Clear playlist',
            danger: true,
            title: 'Clear the playlist?',
        });
        if (ok) {
            actions.clearPlaylist();
        }
    };
    const [hover, setHover] = useState(-1);
    const [drag, setDrag] = useState<SongDrag>();
    const playing = isPlaying(props.model.media);
    // The list from the main process replaces the dragged order
    useEffect(() => setDrag(undefined), [songs.songs.join('\n')]);
    useEffect(() => {
        if (drag?.settling) {
            const timeout = setTimeout(() => setDrag(undefined), 600);
            return () => clearTimeout(timeout);
        }
    }, [drag?.settling]);
    // The song marked as next (up / down keys, X-Touch) scrolls into view when the marker moves
    const rows = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (songs.next >= 0) {
            rows.current?.querySelector(`[data-song="${songs.next}"]`)?.scrollIntoView({block: 'nearest'});
        }
    }, [songs.next]);
    const rowShift = (i: number) => {
        if (!drag?.active) {
            return 0;
        } else if (i === drag.from) {
            return drag.settling ? (drag.to - drag.from) * drag.pitch : drag.dy;
        } else if (drag.from < i && i <= drag.to) {
            return -drag.pitch;
        } else if (drag.to <= i && i < drag.from) {
            return drag.pitch;
        }
        return 0;
    };
    return <div
        className={'tt-playlist' + (props.overlay ? ' tt-playlist-overlay' : '')}
        style={layout ? {flexBasis: layout.width, width: layout.width} : undefined}
    >
        {confirmDialog}
        <div className={'tt-panel-head'}>
            <span className={'tt-panel-title'}>Playlist</span>
            <Hint hint={songs.shuffle ? 'Shuffle is on: songs play in random order; click to play in list order.' :
                'Shuffle: pick the next song at random'}>
                <button
                    type={'button'}
                    className={'tt-small-btn' + (songs.shuffle ? ' tt-small-btn-on' : '')}
                    aria-label={'Shuffle'}
                    aria-pressed={songs.shuffle}
                    onClick={() => actions.setShuffle(!songs.shuffle)}
                ><Icon name={'shuffle'}/></button>
            </Hint>
            <Hint hint={'Add MIDI or SID files to the playlist, or open a show bundle (.zip)'}>
                <button type={'button'} className={'tt-small-btn'} aria-label={'Add songs'} onClick={props.openFiles}>
                    <Icon name={'folder2-open'}/>
                </button>
            </Hint>
            <Hint hint={'Save the playlist with all its songs and their settings as one show bundle (.zip).'}>
                <button
                    type={'button'}
                    className={'tt-small-btn'}
                    aria-label={'Save show bundle'}
                    disabled={songs.songs.length === 0}
                    onClick={actions.saveShow}
                ><Icon name={'save'}/></button>
            </Hint>
            <Hint hint={'Clear the playlist: remove all songs (asks first)'}>
                <button
                    type={'button'}
                    className={'tt-small-btn'}
                    aria-label={'Clear playlist'}
                    disabled={songs.songs.length === 0 || props.model.showMode}
                    onClick={clearAll}
                ><Icon name={'x-circle'}/></button>
            </Hint>
            {layout?.canPin && <Hint hint={layout.pinned ? 'Hide the playlist to make room for the tracks.' :
                'Pin the playlist next to the tracks'}>
                <button
                    type={'button'}
                    className={'tt-small-btn'}
                    aria-label={layout.pinned ? 'Unpin the playlist' : 'Pin the playlist'}
                    onClick={() => layout.setPinned(!layout.pinned)}
                ><Icon name={layout.pinned ? 'pin-angle-fill' : 'pin-angle'}/></button>
            </Hint>}
        </div>
        <div ref={rows} className={'tt-playlist-rows' + (drag?.active ? ' tt-playlist-dragging' : '')}>
            {songs.songs.length === 0 && <div className={'tt-empty-note'}>
                The playlist is empty: open songs or drop them here.
            </div>}
            {songs.songs.map((name, i) => {
                const current = i === songs.current;
                // What Enter / skip loads (and the end of the song, depending on the setting below)
                const next = i === songs.next && !current;
                const dragged = drag?.active && drag.from === i;
                const showTools = hover === i && !drag?.active;
                const shift = rowShift(i);
                return <div
                    key={i + name}
                    data-song={i}
                    className={'tt-song' + (current ? ' tt-song-current' : '') + (next ? ' tt-song-next' : '') +
                        (dragged ? ' tt-song-dragged' : '')}
                    style={shift ? {transform: `translateY(${shift}px)`} : undefined}
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover(-1)}
                    onDoubleClick={() => actions.loadSong(i)}
                    onPointerDown={(ev) => {
                        if (ev.button !== 0 || (ev.target as Element).closest('.tt-song-delete-wrap')) {
                            return;
                        }
                        ev.currentTarget.setPointerCapture(ev.pointerId);
                        const style = getComputedStyle(ev.currentTarget);
                        const pitch = ev.currentTarget.offsetHeight + parseFloat(style.marginBottom || '0');
                        setDrag({active: false, dy: 0, from: i, pitch, startY: ev.clientY, to: i});
                    }}
                    onPointerMove={(ev) => {
                        if (!drag || drag.settling || drag.from !== i) {
                            return;
                        }
                        if (!(ev.buttons & 1)) {
                            // Released without a pointerup reaching the row
                            setDrag(undefined);
                            return;
                        }
                        const dy = ev.clientY - drag.startY;
                        const active = drag.active || Math.abs(dy) > 4;
                        const to = Math.max(0, Math.min(songs.songs.length - 1, drag.from + Math.round(dy / drag.pitch)));
                        setDrag({...drag, active, dy, to});
                    }}
                    onPointerUp={() => {
                        if (drag?.active && drag.to !== drag.from) {
                            actions.moveSong(drag.from, drag.to);
                            setDrag({...drag, settling: true});
                        } else if (!drag?.settling) {
                            if (drag && !drag.active && drag.from === i) {
                                // A plain click marks the song as NEXT
                                const base = songs.next >= 0 ? songs.next : songs.current;
                                if (i !== base) {
                                    actions.stepSong(i - base);
                                }
                            }
                            setDrag(undefined);
                        }
                    }}
                    onPointerCancel={() => setDrag(undefined)}
                >
                    <span className={'tt-song-no'}>
                        {showTools || dragged ? <Icon name={'grip-horizontal'}/> : i + 1}
                    </span>
                    <span className={'tt-type-tag' + (songType(name) === 'SID' ? ' tt-type-sid' : '')}>
                        {songType(name)}
                    </span>
                    <SongName name={name} className={'tt-song-name'}
                        hint={name}/>
                    {(current || next) && <span className={'tt-song-tag' + (current ? ' tt-song-tag-current' : '')}>
                        {current ? (playing ? 'PLAYING' : 'LOADED') : 'NEXT'}
                    </span>}
                    {/* One click removes the song; locked in show mode (a double click must not load a song) */}
                    {showTools && <span className={'tt-song-delete-wrap'} onDoubleClick={(ev) => ev.stopPropagation()}>
                        <Hint hint={props.model.showMode ? 'Songs can\'t be removed in show mode.' :
                            'Remove this song from the playlist'}>
                            <button
                                type={'button'}
                                className={'tt-song-delete'}
                                aria-label={'Remove song'}
                                disabled={props.model.showMode}
                                onClick={() => actions.removeSong(i)}
                            ><Icon name={'trash'}/></button>
                        </Hint>
                    </span>}
                </div>;
            })}
        </div>
        <div className={'tt-playlist-foot'}>
            <label className={'tt-field-label'} htmlFor={'tt-end-mode'}>At the end of a song</label>
            <select
                id={'tt-end-mode'}
                className={'form-select form-select-sm'}
                value={songs.endMode}
                onChange={(ev) => actions.setEndMode(ev.target.value as EndOfSongMode)}
            >
                <option value={'none'}>No auto advance</option>
                <option value={'load'}>Autoload next song</option>
                <option value={'play'}>Autoload and play next song</option>
            </select>
        </div>
        {layout && !props.overlay && <ResizeHandle
            className={'tt-playlist-resize'}
            width={layout.width}
            setWidth={layout.setWidth}
            min={190}
            max={560}
            defaultWidth={PLAYLIST_WIDTH}
            label={'Drag to change the width of the playlist'}
        />}
    </div>;
}

/** Play / Pause: pauses while playing (MIDI), otherwise starts or continues */
export function PlayPauseButton(props: {media: MediaState, className?: string}) {
    const {media} = props;
    const playing = isPlaying(media);
    if (playing && media.canPause) {
        return <Hint hint={`Pause (${shortcutText('playPause')}): Play continues from here.`}>
            <button
                type={'button'}
                className={'tt-transport-btn tt-transport-play ' + (props.className || '')}
                aria-label={'Pause'}
                onClick={actions.pauseMedia}
            ><Icon name={'pause-fill'}/></button>
        </Hint>;
    }
    return <Hint hint={isPaused(media) ? `Continue from the paused position (${shortcutText('playPause')})` :
        `Play (${shortcutText('playPause')})`}>
        <button
            type={'button'}
            className={'tt-transport-btn tt-transport-play ' + (props.className || '')}
            aria-label={isPaused(media) ? 'Continue' : 'Play'}
            disabled={playing || media.type === MediaFileType.none}
            onClick={(ev) => !isKeyboardClick(ev) && actions.startMedia()}
        ><Icon name={'play-fill'}/></button>
    </Hint>;
}

/**
 * Cue point: the song goes back there when it is loaded or stopped (Stop twice: the real start). Sets the cue at the
 * current position; at the cue point itself it removes it. Also key I, and Marker + Play on the X-Touch.
 */
function CueButton(props: {media: MediaState, position: number | undefined}) {
    const {media, position} = props;
    const cue = media.cueMs;
    const atCue = cue !== undefined && position !== undefined && Math.abs(position - cue) < 1;
    const hint = (!media.canSeek ? 'Cue points need a MIDI or SID file' :
        atCue ? `Remove the cue point at ${formatTime(cue)}` :
            cue !== undefined ? `Move the cue point (now at ${formatTime(cue)}) here` :
                'Set a cue point here: loading and stopping the song go there') + ` (${shortcutText('cue')})`;
    return <Hint hint={hint}>
        <button
            type={'button'}
            className={'tt-transport-btn' + (cue !== undefined ? ' tt-transport-on' : '')}
            aria-label={atCue ? 'Remove cue point' : 'Set cue point'}
            aria-pressed={cue !== undefined}
            disabled={!media.canSeek || position === undefined}
            onClick={() => actions.setCue(atCue ? undefined : position)}
        ><Icon name={cue !== undefined ? 'bookmark-fill' : 'bookmark'}/></button>
    </Hint>;
}

/**
 * Stop point: playback ends there as if the song were over (MIDI and SID). Sets it at the current position; at the stop
 * point itself it removes it. Also key O, and Marker + Stop on the X-Touch.
 */
function StopPointButton(props: {media: MediaState, position: number | undefined}) {
    const {media, position} = props;
    const stop = media.stopMs;
    const atStop = stop !== undefined && position !== undefined && Math.abs(position - stop) < 1;
    const usable = media.type !== MediaFileType.none && position !== undefined && position > 0;
    const hint = (atStop ? `Remove the stop point at ${formatTime(stop)}` :
        !usable ? (stop !== undefined ? `Stop point at ${formatTime(stop)}` :
            'Stop point: where the song should end') :
            stop !== undefined ? `Move the stop point (now at ${formatTime(stop)}) here` :
                'Set a stop point here: playback ends there') + ` (${shortcutText('stopPoint')})`;
    return <Hint hint={hint}>
        <button
            type={'button'}
            className={'tt-transport-btn' + (stop !== undefined ? ' tt-transport-on' : '')}
            aria-label={atStop ? 'Remove stop point' : 'Set stop point'}
            aria-pressed={stop !== undefined}
            disabled={!usable && !atStop}
            onClick={() => actions.setStopPoint(atStop ? undefined : position)}
        ><Icon name={stop !== undefined ? 'sign-stop-fill' : 'sign-stop'}/></button>
    </Hint>;
}

function Transport(props: {model: ScreenModel}) {
    const {media, songs, timeline} = props.model;
    const playing = isPlaying(media);
    const active = playing || isPaused(media);
    useTicker(playing);
    const position = positionNow(media);
    const sid = media.type === MediaFileType.sid_dmp || media.type === MediaFileType.sid_emulated;
    const bar = timeline && !timeline.timeBased && position !== undefined ? barAt(timeline, position) : undefined;
    const bpm = timeline && position !== undefined ? bpmAt(timeline, position) : undefined;
    return <div className={'tt-transport'}>
        <Hint hint={media.canSeek ? `Back to the start of the song (${shortcutText('toStart')})` :
            (playing ? 'Restart the song from the beginning' : 'Songs always start from the beginning')}>
            <button
                type={'button'}
                className={'tt-transport-btn'}
                aria-label={'Back to start'}
                disabled={media.canSeek ? !position : !playing}
                onClick={(ev) => {
                    if (isKeyboardClick(ev)) {
                        return;
                    } else if (media.canSeek) {
                        actions.seekMedia(0);
                    } else {
                        actions.stopMedia();
                        actions.startMedia();
                    }
                }}
            ><Icon name={'skip-start-fill'}/></button>
        </Hint>
        <PlayPauseButton media={media}/>
        <Hint hint={media.cueMs !== undefined ? 'Stop and go back to the cue point.' : 'Stop'}>
            <button
                type={'button'}
                className={'tt-transport-btn'}
                aria-label={'Stop'}
                disabled={!active && !(media.canSeek && (position || media.cueMs !== undefined))}
                onClick={actions.stopMedia}
            ><Icon name={'stop-fill'}/></button>
        </Hint>
        <CueButton media={media} position={position}/>
        <StopPointButton media={media} position={position}/>
        <Hint hint={(songs.loop ? 'Loop is on: the song starts again when it ends' :
            'Loop: play the song again when it ends') + ` (key ${shortcutText('loop')})`}>
            <button
                type={'button'}
                className={'tt-transport-btn' + (songs.loop ? ' tt-transport-on' : '')}
                aria-label={'Loop'}
                aria-pressed={songs.loop}
                onClick={() => actions.setLoop(!songs.loop)}
            ><Icon name={'repeat'}/></button>
        </Hint>
        <div className={'tt-time'}>{formatTime(position)}</div>
        {media.type === MediaFileType.midi && !props.model.showMode && <MidiFileTools/>}
        <div className={'tt-time-info'}>
            <div>
                / {formatTime(media.durationMs)}{media.durationOpenEnded && <Hint hint={'The tune was still playing ' +
                    'at the end of the scan, so it may go on longer.'}>
                    <span>+</span>
                </Hint>}
                {bar !== undefined && <span className={'tt-time-bar'}>
                    {' · '}Bar <span className={'tt-mono'}>{bar}</span>
                    {' · '}<span className={'tt-mono'}>{Math.round(bpm)}</span> BPM
                </span>}
                {isPaused(media) && <span className={'tt-paused-tag'}>Paused</span>}
            </div>
            <SongName className={'tt-song-title'} name={`${sid ? 'SID' : 'MIDI'} · ${media.title}`}/>
        </div>
        <PcChip model={props.model}/>
        <SeekBar media={media}/>
    </div>;
}

/** Drag up/down to change, double-click resets (no mouse wheel: in the track rows the wheel scrolls them) */
function Knob(props: {
    value: number, defaultValue: number, onChange: (v: number) => any, label: string, hint: string,
    allowReset?: (current: number, target: number) => boolean,
    // Range (default 0..100) and how the value is shown
    min?: number, max?: number, format?: (v: number) => string,
}) {
    const drag = useRef<{y: number, value: number}>(undefined);
    const min = props.min ?? 0;
    const max = props.max ?? 100;
    const clampValue = (v: number) => Math.round(Math.min(max, Math.max(min, v)));
    const angle = -135 + (props.value - min) / (max - min) * 270;
    return <Hint hint={props.hint}>
        <div
            className={'tt-knob'}
            role={'slider'}
            tabIndex={0}
            aria-label={props.label}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={props.value}
            aria-valuetext={props.format?.(props.value)}
            onPointerDown={(ev) => {
                if (ev.button !== 0) {
                    return;
                }
                ev.preventDefault();
                (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
                drag.current = {value: props.value, y: ev.clientY};
            }}
            onPointerMove={(ev) => {
                if (drag.current && !(ev.buttons & 1)) {
                    drag.current = undefined;
                } else if (drag.current) {
                    const v = drag.current.value + (drag.current.y - ev.clientY) / 120 * (max - min);
                    props.onChange(clampValue(v));
                }
            }}
            onPointerUp={() => drag.current = undefined}
            onPointerCancel={() => drag.current = undefined}
            onLostPointerCapture={() => drag.current = undefined}
            onDoubleClick={() => (props.allowReset?.(props.value, props.defaultValue) ?? true) &&
                props.onChange(props.defaultValue)}
            onKeyDown={(ev) => {
                const step = ev.shiftKey ? 10 : 1;
                if (ev.key === 'ArrowUp' || ev.key === 'ArrowRight') {
                    props.onChange(clampValue(props.value + step));
                } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowLeft') {
                    props.onChange(clampValue(props.value - step));
                }
            }}
        >
            <svg width={26} height={26} viewBox={'0 0 26 26'} aria-hidden={true}>
                <circle cx={13} cy={13} r={10} className={'tt-knob-body'}/>
                <path d={'M13 13V5'} className={'tt-knob-needle'} transform={`rotate(${angle} 13 13)`}/>
            </svg>
            <span className={'tt-knob-value'}>{props.format ? props.format(props.value) : props.value.toFixed(0)}</span>
        </div>
    </Hint>;
}

/** Headphones: the track plays on the PC, through the simulated coils it is routed to */
function ListenButton(props: {model: ScreenModel, track: TrackInfo, isSid: boolean, routed: boolean}) {
    const {model, track} = props;
    const channel = typeof track.id === 'number' ? track.id : undefined;
    const on = channel !== undefined && model.preview.sync.listen.includes(channel);
    const problem = (() => {
        if (props.isSid || channel === undefined) {
            return 'SID tracks can\'t be listened to on the PC yet';
        } else if (!model.preview.available) {
            return 'Not available: the PC preview engine is not built yet ("npm run build-preview")';
        } else if (!props.routed) {
            return 'Route the track to a coil first: it plays through the simulated coils it is routed to';
        }
        return undefined;
    })();
    const hint = on ? 'Listening on the PC; click to stop.' : problem ||
        'Listen to this track on the PC, as its coils would play it.';
    return <Hint hint={hint}>
        <button
            type={'button'}
            className={'tt-mini' + (on ? ' tt-mini-preview' : '')}
            aria-label={'Listen on the PC'}
            aria-pressed={on}
            disabled={!on && !!problem}
            onClick={() => actions.setListen(channel, !on)}
        ><Icon name={'headphones'}/></button>
    </Hint>;
}

/** What plays on the PC right now, with the PC volume */
function PcChip(props: {model: ScreenModel}) {
    const {model} = props;
    const {sync, pcVolume} = model.preview;
    const tracks = model.mixer.tracks.filter((t) => typeof t.id === 'number' && sync.listen.includes(t.id));
    const coils = model.coils.filter((c) => sync.coils.includes(c.id));
    if (tracks.length === 0 && coils.length === 0) {
        return null;
    }
    const names = tracks.length > 0 ? tracks.map((t) => t.name) : coils.map((c) => coilName(c) + ' (preview)');
    return <span className={'tt-pc-chip'}>
        <Icon name={'headphones'}/>
        <Hint hint={tracks.length > 0 ?
            'Tracks being listened to on the PC' :
            'Coils in preview: they play on the PC and do not fire'}>
            <span className={'tt-pc-chip-names'}>PC: {names.join(', ')}</span>
        </Hint>
        <Hint hint={`Volume on the PC: ${Math.round(pcVolume * 100)} %`}>
            <input
                type={'range'}
                className={'form-range tt-pc-volume'}
                aria-label={'Volume on the PC'}
                min={0}
                max={1}
                step={0.01}
                value={pcVolume}
                onChange={(ev) => twinHost.setPcVolume(Number(ev.target.value))}
            />
        </Hint>
        {tracks.length > 0 && <Hint hint={'Stop listening to all tracks'}>
            <button
                type={'button'}
                className={'tt-chip-btn'}
                aria-label={'Stop listening'}
                onClick={() => tracks.forEach((t) => actions.setListen(t.id as number, false))}
            ><Icon name={'x-lg'}/></button>
        </Hint>}
    </span>;
}

// Tracks (song title and channel) whose file pan changes the user agreed to overwrite with the knob: asked once each
const panOverwriteConfirmed = new Set<string>();
// The question is open (the knob keeps sending values while it is dragged)
let panQuestionOpen = false;

/**
 * A track's values of a controller over the song for its bar and draw lane (the first one from the start):
 * - pan: the file's pans, else the knob's pan;
 * - volume: the file's volumes of a track that fades, else 100 % (the line is a modifier on top of the Volume knob);
 * - glide time: the track's start value (the glide fader) and the file's changes after the first note;
 * - any other CC: the file's values (none: the file doesn't set it).
 */
function controllerLine(timeline: SongTimeline, cc: number, channel: number, track: TrackInfo) {
    if (cc === PAN_CC) {
        return timeline.pans?.[channel]?.map((p) => ({ms: p.ms, value: p.pan})) ?? [{ms: 0, value: track.pan ?? 64}];
    } else if (cc === VOLUME_CC) {
        return timeline.volumes?.[channel] ?? [{ms: 0, value: 127}];
    } else if (cc === GLIDE_CC) {
        return [{ms: 0, value: track.glide ?? 0}, ...(timeline.glides?.[channel] ?? [])];
    }
    return timeline.ccs?.[cc]?.[channel] ?? [];
}

// The bar's hint per controller (one short sentence)
function barHint(cc: number) {
    return cc === VOLUME_CC ? 'Volume of this track in the file over the song; its Volume knob scales it.' :
        cc === GLIDE_CC ? 'Glide time of this track over the song; the glide fader sets the start.' :
            `${controllerLabel(cc)} of this track over the song.`;
}

function TrackRow(props: MusicPanelProps & {track: TrackInfo, isSid: boolean, view?: TrackViewWindow, lane?: number}) {
    const {track, model} = props;
    const config = useContext(UIConfigContext);
    const key = String(track.id);
    const ui = props.trackUI.get(key) || {muted: false, solo: false};
    const anySolo = [...props.trackUI.values()].some((t) => t.solo);
    const audible = !ui.muted && (!anySolo || ui.solo);
    const noise = track.id === 'sidSpecial';
    const routedCoils = noise ? [] : model.coils.filter((c) => !(track.perCoil[c.id] || DEFAULT_VOLUME).muted);
    const programs = config?.midiPrograms || [];
    const live = model.mode === 'live';
    // Track tools and program changes: MIDI songs only
    const midiChannel = !props.isSid && !live && typeof track.id === 'number' ? track.id : undefined;
    // Track tools menu (right-click), and the program at the play position (program changes after the start)
    const [menu, setMenu] = useState<TrackMenuPosition>();
    const editState = useMidiEditState();
    const activeChange = midiChannel !== undefined ?
        programChangeAt(model.timeline, midiChannel, positionNow(model.media) ?? 0) : undefined;
    // The file changes this track's pan during the song (bar under its notes); the knob replaces those changes
    const panChanges = midiChannel !== undefined ? (model.timeline?.pans?.[midiChannel]?.length ?? 1) - 1 : 0;
    const [panConfirm, askPan] = useConfirm();
    // Drawing on the lane: the controller chosen in "Bar:" (it follows a change there); "Record pan" armed (the knob's
    // movements go into the file while playing)
    const [drawing, setDrawing] = useState(false);
    const drawCc = drawing ? props.lane ?? PAN_CC : undefined;
    const glideMaxMs = trackGlideMax(routedCoils.length > 0 ? routedCoils : model.coils).maxMs;
    const glideText = (value: number) => `${formatGlide(value, glideMaxMs)} (CC 5 = ${value})`;
    // The line of the controller drawn, or shown in the bar under the notes
    const lineCc = drawCc ?? props.lane ?? PAN_CC;
    const line = useMemo(() => model.timeline && midiChannel !== undefined ?
        controllerLine(model.timeline, lineCc, midiChannel, track) : [],
        [model.timeline, lineCc, midiChannel, track.pan, track.glide]);
    const panArmed = midiChannel !== undefined && editState.panRecord.includes(midiChannel);
    const setPan = (value: number) => {
        const key = `${model.media.title}:${midiChannel}`;
        if (panChanges === 0 || panArmed || panOverwriteConfirmed.has(key)) {
            actions.setPan(track.id as number, value);
        } else if (!panQuestionOpen) {
            panQuestionOpen = true;
            askPan({
                body: <>
                    <p>The knob replaces the {panChanges} pan change{panChanges === 1 ? '' : 's'} of {track.name} with
                        one fixed pan for the whole song.</p>
                </>,
                confirmLabel: 'Overwrite the pan changes',
                title: 'Overwrite all existing pan data?',
            }).then((ok) => {
                panQuestionOpen = false;
                if (ok) {
                    panOverwriteConfirmed.add(key);
                    actions.setPan(track.id as number, value);
                }
            });
        }
    };
    const shownProgram = activeChange ? activeChange.program : track.program;
    // A MIDI song: the program in effect at the play position (the file's program change there, also while playing,
    // else the program at the start; main/midi/MidiEdits.ts changeTrackProgram)
    const pickProgram = (program: number) => {
        if (midiChannel === undefined) {
            actions.setProgram(track.id as number, program);
        } else {
            sendMidiEdit({channel: midiChannel, kind: 'trackProgram', program});
        }
    };
    const programHint = live ? 'Sound preset (VMS program) for this channel' :
        activeChange ? `Sound preset (VMS program) of the program change at ${formatTime(activeChange.ms)}` :
            'Sound preset (VMS program) for this track';
    const openMenu = (ev: React.MouseEvent) => {
        if (midiChannel === undefined || model.showMode) {
            return;
        }
        ev.preventDefault();
        const canvas = (ev.target as Element).closest?.('.tt-lane');
        let atMs: number | undefined;
        let pxPerMs: number | undefined;
        if (canvas && props.view) {
            const rect = canvas.getBoundingClientRect();
            pxPerMs = rect.width / props.view.lengthMs;
            atMs = props.view.startMs + (ev.clientX - rect.left) / pxPerMs;
        }
        setMenu({atMs, channel: midiChannel, pxPerMs, x: ev.clientX, y: ev.clientY});
    };
    // Volumes of a channel that several file tracks share are ignored: not drawn either
    const sharedVolume = drawCc === VOLUME_CC && (model.timeline?.trackCounts?.[midiChannel] ?? 1) > 1;
    const lane = drawCc !== undefined && midiChannel !== undefined && props.view && model.timeline ? <ControllerDrawLane
        timeline={model.timeline}
        cc={drawCc}
        view={props.view}
        values={line}
        valueText={drawCc === GLIDE_CC ? glideText : undefined}
        enabled={!model.showMode && !sharedVolume}
        onDrawn={(fromMs, toMs, points, carry) => sendMidiEdit({
            carry, cc: drawCc, channel: midiChannel, fromMs, kind: 'ccRange', points, toMs,
        })}
        onRemove={(ms) => sendMidiEdit({cc: drawCc, channel: midiChannel, fromMs: ms, kind: 'ccRange', points: [],
            toMs: ms})}
    /> : props.view && model.timeline && typeof track.id === 'number' ? (() => {
        const notes = <NoteLane
            timeline={model.timeline}
            channel={track.id}
            view={props.view}
            colors={routedCoils.slice(0, 2).map((c) => coilColor(c.index))}
            sustainOff={editState.sustainOff.includes(track.id)}
        />;
        // The controller chosen in the header, on tracks that change it: a bar of its own under the notes
        const bar = lineCc === PAN_CC ? (panChanges > 0 ?
            <PanBar timeline={model.timeline} channel={track.id} view={props.view}/> : undefined) :
            line.length > 1 ? <ControllerBar timeline={model.timeline} cc={lineCc} view={props.view} values={line}
                hint={barHint(lineCc)} valueText={lineCc === GLIDE_CC ? glideText : undefined}/> : undefined;
        return bar ? <div className={'tt-lane-stack'}>
            {notes}
            {bar}
        </div> : notes;
    })() : noise && props.view && model.timeline ? <NoiseLane
        timeline={model.timeline}
        view={props.view}
        dim={track.volume.volumePercent === 0}
    /> : undefined;
    return <div className={'tt-track' + (audible || noise ? '' : ' tt-track-silent') + (lane ? ' tt-track-with-lane' : '') +
        (menu ? ' tt-track-menu-open' : '')} onContextMenu={openMenu}>
        {menu && <TrackToolsMenu model={model} at={menu} pxPerMs={menu.pxPerMs} currentProgram={shownProgram}
            startGlide={track.glide ?? 0} glideCoils={routedCoils.length > 0 ? routedCoils : model.coils}
            close={() => setMenu(undefined)} onDraw={() => setDrawing(true)} laneCc={props.lane} normalize={(() => {
                const plan = planNormalize(model, props.trackUI);
                return {
                    enabled: plan.changes.length > 0,
                    hint: plan.reason ?? NORMALIZE_HINT,
                    run: () => runNormalize(plan),
                };
            })()}/>}
        <div className={'tt-track-main'}>
        <div className={'tt-track-buttons'}>
            <Hint hint={noise ? 'The noise channel can only be turned down (Hypervoice has its own row below)' :
                'Mute this track'}>
                <button
                    type={'button'}
                    className={'tt-mini' + (ui.muted ? ' tt-mini-warn' : '')}
                    aria-label={'Mute track'}
                    aria-pressed={ui.muted}
                    disabled={noise}
                    onClick={() => props.setTrackUI(key, {muted: !ui.muted})}
                >M</button>
            </Hint>
            <Hint hint={noise ? 'The noise channel can not be soloed' : 'Solo: only soloed tracks play'}>
                <button
                    type={'button'}
                    className={'tt-mini' + (ui.solo ? ' tt-mini-accent' : '')}
                    aria-label={'Solo track'}
                    aria-pressed={ui.solo}
                    disabled={noise}
                    onClick={() => props.setTrackUI(key, {solo: !ui.solo})}
                >S</button>
            </Hint>
            <ListenButton model={model} track={track} isSid={props.isSid} routed={routedCoils.length > 0}/>
        </div>
        <div className={'tt-track-info'}>
            <div className={'tt-track-line'}>
                <span className={'tt-track-name'} title={track.name}>{track.name}</span>
                {!noise && !live && <span className={'tt-track-sub'}>
                    {props.isSid ? 'SID voice' : `Channel ${(track.id as number) + 1}`}
                </span>}
                {panArmed && <Hint hint={'Record pan is on: turning the Pan knob while playing is recorded into the ' +
                    'file.'}>
                    <button type={'button'} className={'tt-track-flag tt-track-flag-rec'}
                        onClick={() => sendMidiEdit({channel: midiChannel, kind: 'panRecord', on: false})}>
                        <Icon name={'record-fill'}/> Rec pan
                    </button>
                </Hint>}
                {drawCc !== undefined && <Hint hint={sharedVolume ? 'Tracks that share a channel have one volume: ' +
                    'move them to free channels first.' : `Drawing ${controllerText(drawCc)} on the lane; click to finish.`}>
                    <button type={'button'} className={'tt-track-flag tt-track-flag-draw'}
                        onClick={() => setDrawing(false)}>
                        <Icon name={'pencil'}/> Done drawing
                    </button>
                </Hint>}
                {panChanges > 0 && drawCc === undefined && <Hint hint={'The file changes this track\'s pan during the song; ' +
                    'turning Pan replaces it with one fixed pan.'}>
                    <span className={'tt-track-flag'}>Pan changes</span>
                </Hint>}
                {midiChannel !== undefined && editState.sustainOff.includes(midiChannel) &&
                    <Hint hint={'The sustain pedal of this track is ignored (right-click the track to change it)'}>
                        <span className={'tt-track-flag'}>No sustain</span>
                    </Hint>}
                {noise && <span className={'tt-track-sub'}>not a real channel, applies to all voices</span>}
                {!props.isSid && programs.length > 0 &&
                    <Hint hint={model.showMode ? 'Presets are locked in show mode.' : programHint}>
                    <select
                        className={'form-select form-select-sm tt-program' + (activeChange ? ' tt-program-changed' : '')}
                        aria-label={'Sound preset'}
                        disabled={model.showMode}
                        value={shownProgram ?? ''}
                        onChange={(ev) => ev.target.value === '' ? actions.setProgram(track.id as number, -1) :
                            pickProgram(Number(ev.target.value))}
                    >
                        {(live || shownProgram === undefined) &&
                            <option value={''}>{live ? 'Externally selected' : 'Default'}</option>}
                        {programs.map((name, i) => <option key={i} value={i}>{i + 1} · {name}</option>)}
                        {/* A program change of the file beyond the loaded presets: Teslaterm sends preset 1 instead
                            (MidiRedirector) */}
                        {shownProgram !== undefined && shownProgram >= programs.length &&
                            <option value={shownProgram}>
                                {shownProgram + 1} · not a loaded preset (plays preset 1)
                            </option>}
                    </select>
                </Hint>}
            </div>
            {!noise && <CoilRouting model={model} track={track}/>}
        </div>
        {!props.isSid && <Knob
            value={(track.pan ?? 64) - 64}
            defaultValue={0}
            min={-64}
            max={63}
            label={'Pan'}
            format={(v) => v === 0 ? 'C' : (v < 0 ? 'L' : 'R') + Math.abs(v)}
            hint={'Pan of this track, from left to right (MIDI CC 10).'}
            onChange={(v) => setPan(v + 64)}
        />}
        {panConfirm}
        <Knob
            value={track.volume.volumePercent}
            defaultValue={100}
            label={'Track volume'}
            allowReset={model.allowReset}
            hint={noise ? 'Noise volume.' : 'Volume of this track.'}
            onChange={(v) => actions.setVolume({channel: track.id}, {volumePercent: v})}
        />
        </div>
        {lane}
    </div>;
}

/**
 * The coils a track plays on (with more than one coil connected): a chip per coil, filled when the track plays on it;
 * click a chip to switch that coil on or off. Also for SID voices and Hypervoice. Not playing on a coil = muted on it.
 */
function CoilRouting(props: {model: ScreenModel, track: TrackInfo, what?: string}) {
    const {model, track} = props;
    if (model.coils.length < 2) {
        return null;
    }
    const routedCoils = model.coils.filter((c) => !(track.perCoil[c.id] || DEFAULT_VOLUME).muted);
    return <div className={'tt-track-line'}>
        {model.coils.map((coil) => {
            const on = routedCoils.includes(coil);
            const status = model.status(coil).ready ? '' : ` (${model.status(coil).label})`;
            return <Hint key={coil.id} hint={(on ? `${props.what ?? 'Plays'} on ${coilName(coil)}; click to stop that.` :
                `Not on ${coilName(coil)}; click to ${props.what ? 'switch it on there' : 'play it there'}.`) + status}>
                <button
                    type={'button'}
                    className={'tt-coil-chip tt-coil-toggle' + (on ? '' : ' tt-coil-toggle-off')}
                    style={on ? {background: coilColor(coil.index)} : {borderColor: coilColor(coil.index)}}
                    aria-pressed={on}
                    aria-label={`${coilName(coil)}: ${on ? 'on' : 'off'}`}
                    onClick={() => actions.setVolume({coil: coil.id, channel: track.id}, {muted: on})}
                >{coilShort(coil, model.coils)}</button>
            </Hint>;
        })}
        {routedCoils.length === 0 && <span className={'tt-pill-note'}>{props.what ? 'on no coil' : 'plays on no coil'}</span>}
    </div>;
}

/**
 * SID songs: Hypervoice as a channel of its own (lets a coil play more than one SID voice at once). Mute = Hypervoice
 * off; per coil with the coil selector. It is the "muted" part of the SID's special channel (the volume is the noise).
 */
function HypervoiceRow(props: {model: ScreenModel, track: TrackInfo}) {
    const {model, track} = props;
    const off = track.volume.muted;
    return <div className={'tt-track' + (off ? ' tt-track-silent' : '')}>
        <div className={'tt-track-main'}>
            <div className={'tt-track-buttons'}>
                <Hint hint={off ? 'Hypervoice is off: each coil plays one SID voice at a time; click to switch it on.' :
                        'Mute Hypervoice: each coil then plays only one SID voice at a time'}>
                    <button
                        type={'button'}
                        className={'tt-mini' + (off ? ' tt-mini-warn' : '')}
                        aria-label={'Mute Hypervoice'}
                        aria-pressed={off}
                        onClick={() => actions.setVolume({channel: 'sidSpecial'}, {muted: !off})}
                    >M</button>
                </Hint>
            </div>
            <div className={'tt-track-info'}>
                <div className={'tt-track-line'}>
                    <span className={'tt-track-name'}>Hypervoice</span>
                    <span className={'tt-track-sub'}>{off ? 'off' : 'more than one SID voice per coil'}</span>
                </div>
                <CoilRouting model={model} track={track} what={'Hypervoice is on'}/>
            </div>
        </div>
    </div>;
}

// Jog wheel zoom (Scrub held): the visible length changes by this factor per tick
const JOG_ZOOM_PER_TICK = 1.08;

// The note lanes need at least this much width for the whole track list
const MIN_WIDTH_FOR_LANES = 720;
// Default width of the track names, channels, presets and knobs next to the lanes
const TRACK_HEAD_WIDTH = 470;

function useElementWidth(ref: React.RefObject<HTMLElement>) {
    const [width, setWidth] = useState(0);
    useLayoutEffect(() => {
        if (!ref.current) {
            return;
        }
        const observer = new ResizeObserver(() => setWidth(ref.current?.clientWidth || 0));
        observer.observe(ref.current);
        return () => observer.disconnect();
    }, []);
    return width;
}

// Height of the music panel (transport, track list, zoom bar) below which the zoom bar is a slim scroll bar, and the
// margin it has to grow past to switch back
const SLIM_ZOOM_BELOW_PX = 300;
const SLIM_ZOOM_HYSTERESIS_PX = 24;

/** Height of the element's parent (the music panel around the track list) */
function useParentHeight(ref: React.RefObject<HTMLElement>) {
    const [height, setHeight] = useState(0);
    useLayoutEffect(() => {
        const parent = ref.current?.parentElement;
        if (!parent) {
            return;
        }
        const observer = new ResizeObserver(() => setHeight(parent.clientHeight));
        observer.observe(parent);
        return () => observer.disconnect();
    }, []);
    return height;
}

/**
 * Least height for the track list, so it never gives up the SID bar and the header: those and the first row. Measured
 * after every render (setting the same value again doesn't render)
 */
function useTracksMinHeight(ref: React.RefObject<HTMLElement>) {
    const [minHeight, setMinHeight] = useState(0);
    useLayoutEffect(() => {
        const list = ref.current;
        if (!list) {
            return;
        }
        let height = 0;
        for (const part of list.querySelectorAll<HTMLElement>(':scope > .tt-sid-bar, :scope > .tt-track-head')) {
            height += part.offsetHeight;
        }
        const firstRow = list.querySelector<HTMLElement>(':scope > .tt-track-rows > :first-child');
        setMinHeight(height + (firstRow?.offsetHeight ?? 0));
    });
    return minHeight;
}

// Controllers added with "Other CC…" (the dropdown of the bar under the notes), for this session
const extraControllers: number[] = [];

/** The number field of "Other CC…": has the focus when the dialog opens, Enter adds the bar */
function ControllerNumberInput(props: {onChange: (value: number) => any}) {
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => {
        // After the dialog has focused its button
        const timer = setTimeout(() => ref.current?.focus(), 150);
        return () => clearTimeout(timer);
    }, []);
    return <input ref={ref} type={'number'} className={'form-control'} min={1} max={119}
        aria-label={'Controller number (CC)'} placeholder={'Controller number, e.g. 102'}
        onChange={(ev) => props.onChange(ev.target.value === '' ? NaN : Number(ev.target.value))}
        onKeyDown={(ev) => {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                ev.currentTarget.closest('.modal')?.querySelector<HTMLButtonElement>('.modal-footer .btn-primary')
                    ?.click();
            }
        }}/>;
}

// The controller in the bar under the notes, kept for the session (the track list is gone while a coil's tab shows)
let shownLaneParam = PAN_CC;

// The part of the song the track view shows, with the song it belongs to (SongTimeline.song) and that song's length.
// Kept for the window (session storage): the track list is mounted again after a coil's tab or the VMS editor, and the
// window can be reloaded
const VIEW_STORAGE_KEY = 'tt.track-view';

interface SongView {
    durationMs: number;
    song?: string;
    view: TrackViewWindow;
}

function loadSongView(): SongView | undefined {
    try {
        return JSON.parse(sessionStorage.getItem(VIEW_STORAGE_KEY) ?? 'null') ?? undefined;
    } catch (e) {
        return undefined;
    }
}

function storeSongView(state: SongView) {
    try {
        sessionStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
        // Only for a reload of the window
    }
}

/**
 * The view for a timeline: a song that was loaded shows all of it; the same song (after an edit, undo, or loaded again)
 * keeps the view it had (`before`: as set, with the song's length then), fitted into its new length
 */
function viewForTimeline(timeline: SongTimeline, before: SongView | undefined): TrackViewWindow {
    if (!before || before.song !== timeline.song) {
        return wholeSongWindow(timeline);
    }
    // All of the song was visible: stays so if its length changed (an edit removed or brought back its last notes)
    const wasWhole = before.view.startMs <= 0 && before.view.lengthMs >= before.durationMs - 0.5;
    return wasWhole ? wholeSongWindow(timeline) : clampWindow(timeline, before.view);
}

function TrackList(props: MusicPanelProps) {
    const {model} = props;
    // Live mode: the input's 16 MIDI channels, without note lanes
    const live = model.mode === 'live';
    const isSid = !live && (model.media.type === MediaFileType.sid_dmp ||
        model.media.type === MediaFileType.sid_emulated);
    const sidSettings = model.mixer.tracks.find((t) => t.id === 'sidSpecial')?.volume;
    const sidInfo = model.media.sidInfo;
    const container = useRef<HTMLDivElement>(null);
    const ruler = useRef<HTMLDivElement>(null);
    const width = useElementWidth(container);
    // Little height for the music panel: the zoom bar becomes a slim scroll bar (switches back a bit higher, so it
    // doesn't flicker while resizing; the panel's own height doesn't change with the switch)
    const panelHeight = useParentHeight(container);
    const tracksMinHeight = useTracksMinHeight(container);
    const normalize = planNormalize(model, props.trackUI);
    const [laneParam, setLaneParamState] = useState<number>(shownLaneParam);
    const setLaneParam = (cc: number) => {
        shownLaneParam = cc;
        setLaneParamState(cc);
    };
    // "Other CC…": asks for a controller number and adds its bar to the dropdown for this session
    const [otherConfirm, askOther] = useConfirm();
    const [, setOtherCount] = useState(0);
    const pickOther = (problem?: string) => {
        let draft = NaN;
        askOther({
            body: <>
                <p>Shows this controller in the bar under the notes and lets you draw it, for this session.</p>
                {problem && <p className={'tt-text-warn'}>{problem}</p>}
                {/* A new field each time the dialog opens (not the last number again) */}
                <ControllerNumberInput key={Date.now()} onChange={(value) => draft = value}/>
            </>,
            confirmLabel: 'Add the bar',
            title: 'Other controller (CC)',
        }).then((ok) => {
            const cc = Math.round(draft);
            if (!ok) {
                return;
            }
            if (!(cc >= 1 && cc <= 119) || !(hasControllerBar(cc) || cc === PAN_CC || cc === VOLUME_CC)) {
                pickOther(Number.isNaN(draft) ? 'Enter a number from 1 to 119.' : !(cc >= 1 && cc <= 119) ?
                    `${draft} is not a controller number (1 to 119).` :
                    `CC ${cc} is part of other messages (bank select, data entry or (N)RPN); pick another number.`);
                return;
            }
            if (hasControllerBar(cc) && !extraControllers.includes(cc)) {
                extraControllers.push(cc);
                setOtherCount((n) => n + 1);
            }
            setLaneParam(cc);
        });
    };
    const [slimZoom, setSlimZoom] = useState(false);
    useEffect(() => {
        if (panelHeight > 0) {
            setSlimZoom((slim) => slim ? panelHeight < SLIM_ZOOM_BELOW_PX + SLIM_ZOOM_HYSTERESIS_PX :
                panelHeight < SLIM_ZOOM_BELOW_PX);
        }
    }, [panelHeight]);
    // SID songs get their notes from a run through the emulator (main/sid/SidPreview.ts), once it is done
    const timeline = model.timeline;
    // The controllers the song changes during playback (besides pan, volume and glide time), for the dropdown
    const songCcs = useMemo(() => Object.entries(timeline?.ccs ?? {})
        .filter(([cc, byChannel]) => Number(cc) !== GLIDE_CC && Object.values(byChannel).some((l) => l.length > 1))
        .map(([cc]) => Number(cc)).sort((a, b) => a - b), [timeline]);
    // The view as the user (or loading the song) set it, with its song and the song's length then. An edit of the
    // song (it sends a new timeline) only fits it into the new length and keeps it, so undo brings back a zoom that a
    // shorter song had to cut. Only a different song resets it (to all of it)
    const wanted = useRef<SongView>(undefined);
    // The view last fitted to a timeline (any other view comes from the user, or follows the play position)
    const fitted = useRef<TrackViewWindow>(undefined);
    const [view, setView] = useState<TrackViewWindow>(() => {
        if (!timeline) {
            return wholeSongWindow(timeline);
        }
        const stored = loadSongView();
        const initial = viewForTimeline(timeline, stored);
        wanted.current = stored?.song === timeline.song ? stored :
            {durationMs: timeline.durationMs, song: timeline.song, view: initial};
        fitted.current = initial;
        return initial;
    });
    useEffect(() => {
        // No timeline: no song, or a SID song's notes are still being worked out (the view stays until they arrive)
        if (!timeline) {
            return;
        }
        const next = viewForTimeline(timeline, wanted.current);
        if (wanted.current?.song !== timeline.song) {
            wanted.current = {durationMs: timeline.durationMs, song: timeline.song, view: next};
        }
        fitted.current = next;
        setView(next);
    }, [timeline]);
    useEffect(() => {
        if (timeline && view !== fitted.current) {
            wanted.current = {durationMs: timeline.durationMs, song: timeline.song, view};
        }
        if (wanted.current) {
            storeSongView(wanted.current);
        }
    }, [view]);
    const lanes = !live && !!timeline && timeline.durationMs > 0 && width >= MIN_WIDTH_FOR_LANES;
    // X-Touch jog wheel (Scrub off): scrolls the lanes, 1/32 of the visible part per tick
    useSurfaceScroll((ticks) => setView((old) => clampWindow(timeline, {
        lengthMs: old.lengthMs, startMs: old.startMs + ticks * old.lengthMs / 32,
    })), lanes);
    // Jog wheel while Scrub is held: zooms (clockwise = in), around the play position if it is visible
    useSurfaceZoom((ticks) => setView((old) => {
        const position = positionNow(model.media);
        const center = position !== undefined && position >= old.startMs && position <= old.startMs + old.lengthMs ?
            position : undefined;
        return zoomWindow(timeline, old, Math.pow(JOG_ZOOM_PER_TICK, -ticks), center);
    }), lanes);
    // Scrubbing with the jog wheel moves by a step that fits the zoom (250 ms per tick when 16 bars are shown)
    useEffect(() => {
        const defaultLength = referenceLengthMs(timeline);
        setSurfaceScrubStep(lanes && defaultLength > 0 ? 250 * view.lengthMs / defaultLength : 0);
    }, [lanes, view.lengthMs, timeline]);
    const [headWidth, setHeadWidth] = useStoredState('tt.tracks.headWidth', TRACK_HEAD_WIDTH);
    // Clicking or dragging over the lanes moves the song position (only while not playing; no sound)
    const playing = isPlaying(model.media);
    const canScrub = lanes && !!model.media.canSeek && !playing;
    const [scrubMs, setScrubMs] = useState<number>();
    const lastSeek = useRef(0);
    const timeAt = (clientX: number) => {
        const rect = ruler.current.getBoundingClientRect();
        const ms = view.startMs + (clientX - rect.left) / rect.width * view.lengthMs;
        return Math.max(0, Math.min(timeline.durationMs, ms));
    };
    const scrubTo = (clientX: number, final: boolean) => {
        const ms = timeAt(clientX);
        setScrubMs(final ? undefined : ms);
        if (final || Date.now() - lastSeek.current > 60) {
            lastSeek.current = Date.now();
            actions.seekMedia(ms);
        }
    };
    useEffect(() => {
        if (playing) {
            setScrubMs(undefined);
        }
    }, [playing]);
    /*
     * Mouse wheel anywhere in the track view (track list, lanes, bars, draw lanes, header, zoom bar, the banners above):
     * the same everywhere, wherever the pointer is.
     * - Wheel: the track rows up / down. When they can't move further nothing else scrolls (not the song, not the
     *   page); only a panel too low for even one row scrolls as a whole then.
     * - Shift + wheel, or a sideways touchpad swipe: through the song; over the zoom bar the plain wheel too.
     * - Ctrl + wheel: zoom (around the pointer over the lanes, else around the middle).
     * Open menus and dialogs keep their own scrolling. The track rows' knobs don't take the wheel (drag them).
     * + / - zoom too.
     */
    const latest = useRef({lanes, timeline, view});
    latest.current = {lanes, timeline, view};
    useEffect(() => {
        const panel = container.current?.parentElement;
        if (!panel) {
            return;
        }
        const onWheel = (ev: WheelEvent) => {
            const target = ev.target as Element;
            if (!target.closest?.('.tt-tracks, .tt-zoombar, .tt-log-prompt') ||
                target.closest('.dropdown-menu, .modal')) {
                return;
            }
            ev.preventDefault();
            const {lanes: withLanes, timeline: tl, view: v} = latest.current;
            const rect = ruler.current?.getBoundingClientRect();
            const toPixels = (delta: number, page: number) => ev.deltaMode === WheelEvent.DOM_DELTA_LINE ? delta * 40 :
                ev.deltaMode === WheelEvent.DOM_DELTA_PAGE ? delta * page : delta;
            if (ev.ctrlKey) {
                if (withLanes && tl && rect) {
                    const overLanes = ev.clientX >= rect.left && ev.clientX <= rect.right;
                    const center = overLanes ? v.startMs + (ev.clientX - rect.left) / rect.width * v.lengthMs :
                        v.startMs + v.lengthMs / 2;
                    setView(zoomWindow(tl, v, ev.deltaY > 0 ? 1.25 : 0.8, center));
                }
                return;
            }
            // Windows may turn Shift + wheel into deltaX already: either one counts, once. Over the zoom bar (or the slim
            // scroll bar) the plain wheel goes through the song as well
            const alongSong = ev.shiftKey || !!target.closest('.tt-zoombar');
            const sideways = alongSong ? (Math.abs(ev.deltaX) >= Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY) :
                Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : 0;
            if (sideways !== 0 || alongSong) {
                if (withLanes && tl && rect && sideways !== 0) {
                    const pixels = toPixels(sideways, rect.width);
                    setView(clampWindow(tl, {lengthMs: v.lengthMs, startMs: v.startMs + pixels / rect.width * v.lengthMs}));
                }
                return;
            }
            const rows = container.current?.querySelector<HTMLElement>('.tt-track-rows');
            const pixels = toPixels(ev.deltaY, rows?.clientHeight ?? 300);
            const canMove = (element: HTMLElement | null | undefined) => !!element && (pixels < 0 ?
                element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1);
            if (canMove(rows)) {
                rows.scrollTop += pixels;
            } else if (canMove(panel)) {
                panel.scrollTop += pixels;
            }
        };
        panel.addEventListener('wheel', onWheel, {passive: false});
        return () => panel.removeEventListener('wheel', onWheel);
    }, []);
    useEffect(() => {
        if (!lanes) {
            return;
        }
        const onKey = (ev: KeyboardEvent) => {
            if (isTyping(ev.target) || ev.ctrlKey || ev.metaKey || ev.altKey || document.querySelector('.modal.show')) {
                return;
            }
            const {timeline: tl, view: v} = latest.current;
            if (isShortcut('zoomIn', ev)) {
                setView(zoomWindow(tl, v, 0.5));
            } else if (isShortcut('zoomOut', ev)) {
                setView(zoomWindow(tl, v, 2));
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [lanes]);
    return <>
    <div
        className={'tt-tracks' + (lanes ? ' tt-tracks-lanes' : '') + (canScrub ? ' tt-tracks-scrub' : '')}
        ref={container}
        style={{'--tt-track-head-w': `${headWidth}px`, minHeight: tracksMinHeight || undefined} as React.CSSProperties}
        onPointerDown={(ev) => {
            // Not on a lane that is drawing the pan (that one takes the mouse itself)
            if (!canScrub || ev.button !== 0 || !(ev.target as Element).closest('.tt-lane, .tt-panbar, .tt-ruler') ||
                (ev.target as Element).closest('.tt-lane-draw')) {
                return;
            }
            ev.currentTarget.setPointerCapture(ev.pointerId);
            scrubTo(ev.clientX, false);
        }}
        onPointerMove={(ev) => {
            if (scrubMs !== undefined && !(ev.buttons & 1)) {
                setScrubMs(undefined);
            } else if (scrubMs !== undefined) {
                scrubTo(ev.clientX, false);
            }
        }}
        onPointerUp={(ev) => scrubMs !== undefined && scrubTo(ev.clientX, true)}
        onPointerCancel={() => setScrubMs(undefined)}
    >
        {otherConfirm}
        {lanes && <ResizeHandle
            className={'tt-track-head-resize'}
            width={headWidth}
            setWidth={setHeadWidth}
            min={300}
            max={Math.max(300, width - 260)}
            defaultWidth={TRACK_HEAD_WIDTH}
            label={'Drag to change the width of the track names'}
        />}
        {isSid && sidSettings && <div className={'tt-sid-bar'}>
            <span className={'tt-type-tag tt-type-sid'}>SID</span>
            <span className={'tt-sid-title'}>
                <span className={'tt-track-name'}>{model.media.title}</span>
                {sidInfo?.author && <span className={'tt-track-sub'}>{sidInfo.author}</span>}
                {sidInfo?.released && <span className={'tt-track-sub'}>{sidInfo.released}</span>}
            </span>
            <span className={'tt-spacer'}/>
            {sidInfo && sidInfo.songs > 1 && <Hint hint={'Which tune of the SID file to play (switching stops the ' +
                'song).'}>
                <label className={'tt-sid-subtune'}>
                    <span className={'tt-field-label'}>Tune</span>
                    <select
                        className={'form-select form-select-sm'}
                        aria-label={'Subtune'}
                        value={sidInfo.subtune}
                        onChange={(ev) => actions.setSidSubtune(Number(ev.target.value))}
                    >
                        {Array.from({length: sidInfo.songs}, (_, i) => <option key={i} value={i}>
                            {i + 1} of {sidInfo.songs}
                        </option>)}
                    </select>
                </label>
            </Hint>}
        </div>}
        <div className={'tt-track-head'}>
            <div className={'tt-track-head-main'}>
                <span>{isSid ? 'SID voice · coils' : 'Track · channel · sound preset · coils'}</span>
                {!live && <Hint hint={normalize.reason ?? NORMALIZE_HINT}>
                    <button type={'button'} className={'tt-chip-btn tt-track-head-btn'}
                        disabled={normalize.changes.length === 0} onClick={() => runNormalize(normalize)}>
                        Normalize
                    </button>
                </Hint>}
                {lanes && !isSid && <Hint hint={'What the bar under the notes shows on tracks that change it.'}>
                    <select className={'form-select form-select-sm tt-lane-param'} aria-label={'Bar under the notes'}
                        value={laneParam} onChange={(ev) => ev.target.value === 'other' ? pickOther() :
                            setLaneParam(Number(ev.target.value))}>
                        {/* The chosen one stays in the list if the loaded song doesn't change it */}
                        {[...new Set([PAN_CC, VOLUME_CC, GLIDE_CC, ...songCcs, ...extraControllers, laneParam])].map((cc) =>
                            <option key={cc} value={cc}>Bar: {controllerText(cc)}</option>)}
                        <option value={'other'}>Other CC…</option>
                    </select>
                </Hint>}
                {!isSid && <span className={'tt-track-head-vol'}>Pan</span>}
                <span className={'tt-track-head-vol'}>Vol</span>
            </div>
            {lanes && <div className={'tt-ruler-wrap'} ref={ruler}>
                <BarRuler timeline={timeline} view={view} media={model.media}/>
            </div>}
        </div>
        {/* Only the rows scroll: the header with the ruler above and the zoom bar below stay in view */}
        <div className={'tt-track-rows'}>
            {model.mixer.tracks.length === 0 && <div className={'tt-empty-note'}>This song has no tracks.</div>}
            {model.mixer.tracks.map((track) => <TrackRow
                {...props}
                key={String(track.id)}
                track={track}
                isSid={isSid}
                view={lanes ? view : undefined}
                lane={laneParam}
            />)}
            {isSid && model.mixer.tracks.filter((t) => t.id === 'sidSpecial').map((track) =>
                <HypervoiceRow key={'hypervoice'} model={model} track={track}/>)}
        </div>
        {lanes && <CueLine media={model.media} view={view} lanes={ruler}/>}
        {lanes && <CueLine media={model.media} view={view} lanes={ruler} stop/>}
        {lanes && <Playhead
            media={model.media}
            timeline={timeline}
            view={view}
            scrubMs={scrubMs}
            lanes={ruler}
            onPage={(startMs) => setView((old) => clampWindow(timeline, {lengthMs: old.lengthMs, startMs}))}
        />}
    </div>
    {lanes && <ZoomBar timeline={timeline} view={view} setView={setView} media={model.media} slim={slimZoom}/>}
    </>;
}

/** Playback tab in Music mode */
export function MusicPanel(props: MusicPanelProps) {
    const {model} = props;
    const config = useContext(UIConfigContext);
    // Undo / redo / save of the loaded MIDI file (track tools)
    useMidiEditHotkeys(model.media.type === MediaFileType.midi && !model.showMode);
    const [picker, openFiles] = useFilePicker();
    const narrow = useWindowWidth() < NARROW_WIDTH;
    const [listOpen, setListOpen] = useState(false);
    const [pinned, setPinned] = useStoredState('tt.playlist.pinned', true);
    const [listWidth, setListWidth] = useStoredState('tt.playlist.width', PLAYLIST_WIDTH);
    const overlayList = narrow || !pinned;
    const layout: PlaylistLayout = {
        canPin: !narrow,
        pinned: !overlayList,
        setPinned: (pin) => {
            setPinned(pin);
            setListOpen(false);
        },
        setWidth: setListWidth,
        width: overlayList ? PLAYLIST_WIDTH : listWidth,
    };
    const [vmsWarning, setVmsWarning] = useState(false);
    const [vmsWarningOff, setVmsWarningOff] = useState(false);
    const isSid = model.media.type === MediaFileType.sid_dmp || model.media.type === MediaFileType.sid_emulated;
    const hasSong = model.media.type !== MediaFileType.none;
    const railButton = (icon: string, label: string, hint: string, onClick: () => any, active = false,
                        disabled = false) =>
        <Hint hint={hint} placement={'right'}>
            <button type={'button'} className={'tt-rail-btn' + (active ? ' tt-rail-btn-on' : '')} onClick={onClick}
                disabled={disabled}>
                <Icon name={icon}/>{label}
            </button>
        </Hint>;
    return <div className={'tt-music'}>
        {picker}
        <div className={'tt-rail'}>
            {railButton('sliders2-vertical', 'VMS', model.showMode ? 'The VMS editor is locked in show mode' :
                'Edit the VMS sound presets', () => {
                if (isSid && !vmsWarningOff) {
                    setVmsWarning(!vmsWarning);
                } else {
                    props.openVMSEditor();
                }
            }, false, model.showMode)}
            {overlayList && railButton(
                'music-note-list', 'List', 'Show the playlist', () => setListOpen(!listOpen),
                listOpen,
            )}
            {railButton('folder2-open', 'Open', 'Open MIDI or SID files (adds them to the playlist)', openFiles)}
            {vmsWarning && <div className={'tt-callout tt-callout-warn'}>
                <div className={'tt-callout-title'}>VMS presets don't affect SID playback</div>
                <div className={'tt-callout-text'}>
                    The loaded song is a SID file; presets only change how MIDI songs sound.
                </div>
                <div className={'tt-callout-buttons'}>
                    <button type={'button'} className={'btn btn-primary btn-sm'} onClick={props.openVMSEditor}>
                        Open editor
                    </button>
                    <button
                        type={'button'}
                        className={'btn btn-outline-secondary btn-sm'}
                        onClick={() => {
                            setVmsWarningOff(true);
                            setVmsWarning(false);
                        }}
                    >Don't show again</button>
                    <button type={'button'} className={'btn btn-link btn-sm'} onClick={() => setVmsWarning(false)}>
                        Cancel
                    </button>
                </div>
            </div>}
        </div>
        {(!overlayList || listOpen) && model.mode !== 'live' &&
            <Playlist model={model} openFiles={openFiles} overlay={overlayList} layout={layout}/>}
        <div className={'tt-music-main'}>
            {model.mode === 'live' ? <>
                <LiveInputBar/>
                <TrackList {...props}/>
            </> : hasSong ? <>
                <Transport model={model}/>
                {model.media.type === MediaFileType.midi &&
                    <PresetOffer model={model} programs={config?.midiPrograms || []}
                        drumPrograms={config?.midiDrumPrograms}/>}
                {model.media.type === MediaFileType.midi && <SharedChannelsOffer model={model}/>}
                <TrackList {...props}/>
            </> : <div className={'tt-load-card'}>
                <Icon name={'music-note-beamed'} className={'tt-load-icon'}/>
                <div className={'tt-load-title'}>Load a song</div>
                <div className={'tt-load-text'}>
                    Open MIDI or SID files, or drop them anywhere on this window.
                </div>
                <button type={'button'} className={'btn btn-primary'} onClick={openFiles}>Open file…</button>
            </div>}
        </div>
    </div>;
}
