import React, {useEffect, useRef, useState} from "react";
import {Hint} from "../../TTWidgets";
import {CanvasComponent} from "./CanvasComponent";
import {TELEMETRY_RATE} from "./ScopeMemory";
import {centreOn, isDefaultView, samplesPerPixel, sampleToX, ScopeView, viewOfSpan, zoomTime} from "./ScopeView";
import {BASE_DIVISIONS, cssColor, OscilloscopeTrace} from "./Trace";
import {ChunkedLine} from "./Traces";
import {formatDuration} from "./Trigger";

/*
 * The sample memory as a thin strip above the screen (as bench scopes show their memory): every channel squeezed to
 * the strip's width, the part on the screen bright between brackets, the rest dimmed. Click or drag in it to move the
 * screen there; drag a bracket to change how much time the screen shows (the other bracket stays). The mouse wheel
 * over it zooms in time only (also with Ctrl or Shift held, which do other things in the picture): about the time under
 * the mouse when that is on the screen, else about the middle of the screen.
 *
 * The strip shows the whole memory as long as the bracketed part stays wide enough to grab there (FULL_MIN_WINDOW_PX).
 * Zoomed in further, it shows only a stretch of the memory around the screen (the strip zooms too), so the bracketed
 * part keeps about WINDOW_SHARE of its width; a thin line along its bottom then marks where that stretch lies in the whole memory. The
 * stretch stays while the screen is moved or zoomed a little inside it (its bracketed part may then be between half
 * and twice that width) and follows the screen when it reaches an end. A drag that pushes the bracketed part past an
 * end of the stretch scrolls it along (a bracket pushed past an end widens the stretch instead), so a single drag
 * reaches every part of the memory; the stretch only changes its scale between drags.
 */

// How close (pixels) the mouse has to be to a bracket to grab it
const EDGE_GRAB = 5;
// The strip shows the whole memory while the bracketed part is at least this wide there (once it shows a stretch: until
// the bracketed part would be FULL_RETURN_WINDOW_PX wide in the whole memory, so it doesn't switch back and forth)
const FULL_MIN_WINDOW_PX = 20;
const FULL_RETURN_WINDOW_PX = 30;
// Share of the strip the bracketed part takes when the strip shows only a stretch of the memory
const WINDOW_SHARE = 1 / 16;
// ... but at least this many pixels on a narrow strip (so the stretch is at most strip width / this times the screen)
const MIN_WINDOW_PX = 48;
// The stretch is kept while its bracketed part is between 1 / REFIT and REFIT times the width it is fitted to
const REFIT = 2;
// While a drag pushes past an end: strip widths per second per pixel pushed past it (and the same as the growth of
// the stretch when a bracket is pushed past its end), and the most pixels that count
const SCROLL_RATE = 0.02;
const MAX_PUSH_PX = 100;
// Scrolling goes faster the longer it is pushed: twice as fast after every second of it, at most this many times
const MAX_SPEED_UP = 16;
// The last pixels at each end of the strip count as pushing past it (the strip may end at the edge of the screen)
const END_ZONE_PX = 10;

export interface MemoryOverviewProps {
    traces: OscilloscopeTrace[];
    view: ScopeView;
    // Width of the screen in pixels (the view is in samples per screen pixel)
    screenWidth: number;
    // Samples in the memory
    history: number;
    // Samples received so far (ScopeStore.totalTicks): a stretch scrolled back stays on its samples as new ones come
    totalTicks: number;
    setView: (view: ScopeView) => void;
    markerFromRight?: number;
    // Where the scope was stopped and started again (ScopeStore.gaps): the traces are not joined across it
    gaps?: number[];
}

/** The part of the memory the strip shows, in samples from the newest sample */
interface Stretch {
    newest: number;
    span: number;
    // The whole memory (span = history)
    full: boolean;
}

function fullStretch(history: number): Stretch {
    return {full: true, newest: 0, span: Math.max(1, history)};
}

/** How many screens wide the stretch is when the strip shows only part of the memory */
function stretchRatio(stripWidth: number) {
    return Math.max(2, Math.min(1 / WINDOW_SHARE, stripWidth / MIN_WINDOW_PX));
}

/**
 * The stretch for a view: the whole memory if the bracketed part is wide enough there, else the previous stretch while
 * it still fits (moved just enough to hold the screen), else a new one around the screen that keeps the bracketed part
 * where it was in the strip.
 */
function fitStretch(previous: Stretch | undefined, view: ScopeView, visible: number, history: number, stripWidth: number) {
    const widthInWhole = visible / Math.max(1, history) * stripWidth;
    const fitted = visible * stretchRatio(stripWidth);
    if (widthInWhole >= (previous && !previous.full ? FULL_RETURN_WINDOW_PX : FULL_MIN_WINDOW_PX) || fitted >= history) {
        return fullStretch(history);
    }
    let {newest, span} = previous ?? fullStretch(history);
    if (previous && !previous.full && span >= fitted / REFIT && span <= fitted * REFIT) {
        newest = Math.min(newest, view.panSamples);
        newest = Math.max(newest, view.panSamples + visible - span);
    } else {
        const centre = view.panSamples + visible / 2;
        // Where the middle of the screen is in the strip (0: left end), kept a little away from the ends
        const along = Math.max(0.1, Math.min(0.9, 1 - (centre - newest) / span));
        span = fitted;
        newest = centre - (1 - along) * span;
    }
    return {full: false, newest: Math.max(0, Math.min(history - span, newest)), span};
}

/** The traces as drawn last (see drawTraces), to be reused while new samples move them by less than a pixel */
interface TraceCache {
    canvas: HTMLCanvasElement;
    // What was drawn: size, traces, the stretch's span, where the stretch's newest edge was (in received samples)
    key: string;
    span: number;
    newestTick: number;
}

function traceKey(props: MemoryOverviewProps, width: number, height: number, full: boolean) {
    const traces = props.traces.map((t) => `${t.config.name}/${t.config.wavecolor}/${t.config.basePerDiv}/` +
        `${t.config.baseOffset}`).join(',');
    const gaps = (props.gaps ?? []).map((gap) => props.totalTicks - gap).join(',');
    return `${width}x${height}|${full}|${traces}|${gaps}`;
}

/**
 * The traces of the stretch onto `target`. layer: a canvas to draw each trace on before it goes onto the strip. The
 * traces are a little transparent, and their lines are stroked in pieces (ChunkedLine, for speed) whose ends lie on top
 * of each other: drawn opaque on the layer and copied with the transparency, each trace looks like one line.
 */
function drawTraces(
    target: CanvasRenderingContext2D, width: number, height: number, props: MemoryOverviewProps, stretch: Stretch,
    layer: HTMLCanvasElement,
) {
    const canvas = target.canvas;
    if (layer.width !== canvas.width || layer.height !== canvas.height) {
        layer.width = canvas.width;
        layer.height = canvas.height;
    }
    const scale = canvas.width / Math.max(1, width);
    const ctx = layer.getContext('2d');
    const toX = (fromRight: number) => width - (fromRight - stretch.newest) / stretch.span * width;
    const samplesPerX = stretch.span / Math.max(1, width);
    for (const trace of props.traces) {
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, width, height);
        // Always the channel's full range, whatever scale the screen shows
        const range = trace.config.basePerDiv * BASE_DIVISIONS || 1;
        const y = (value: number) => {
            const relative = (value - trace.config.baseOffset) / range;
            return height - 2 - Math.max(0, Math.min(1, relative)) * (height - 4);
        };
        ctx.strokeStyle = trace.config.wavecolor;
        ctx.lineWidth = 1;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const line = new ChunkedLine(ctx);
        const isGapBetween = (newer: number, older: number) => props.gaps?.some((gap) => gap > newer && gap <= older);
        if (samplesPerX < 1) {
            // Fewer samples than pixels (a short stretch): a line through the samples
            const first = Math.max(0, Math.floor(stretch.newest) - 1);
            const last = Math.min(trace.history - 1, Math.ceil(stretch.newest + stretch.span) + 1);
            let lastDrawn: number | undefined;
            for (let fromRight = first; fromRight <= last; ++fromRight) {
                const stats = trace.spanFromRight(fromRight, fromRight);
                if (!stats) {
                    continue;
                }
                if (lastDrawn !== undefined && isGapBetween(lastDrawn, fromRight)) {
                    line.breakLine();
                }
                lastDrawn = fromRight;
                line.point(toX(fromRight), y((stats.min + stats.max) / 2));
            }
        } else {
            // The lowest and highest value of each pixel column, so short peaks still show
            let lastNewer: number | undefined;
            for (let x = width; x >= 0; --x) {
                const newer = Math.max(0, Math.round(stretch.newest + (width - x) * samplesPerX));
                const older = Math.max(newer, Math.round(stretch.newest + (width - x + 1) * samplesPerX) - 1);
                if (newer >= trace.history) {
                    break;
                }
                const stats = trace.spanFromRight(newer, older);
                if (!stats) {
                    continue;
                }
                if (lastNewer !== undefined && isGapBetween(lastNewer, newer)) {
                    line.breakLine();
                }
                lastNewer = newer;
                line.point(x, y(stats.max));
                if (stats.min !== stats.max) {
                    line.point(x, y(stats.min));
                }
            }
        }
        line.finish();
        // The trace onto the target, pixel for pixel
        target.save();
        target.resetTransform();
        target.globalAlpha = 0.85;
        target.drawImage(layer, 0, 0);
        target.restore();
    }
}

/** The part on the screen between brackets, the rest dimmed; the trigger point; where a stretch lies in the memory */
function drawFrame(
    ctx: CanvasRenderingContext2D, width: number, height: number, props: MemoryOverviewProps, stretch: Stretch,
) {
    const toX = (fromRight: number) => width - (fromRight - stretch.newest) / stretch.span * width;
    ctx.save();
    const newest = props.view.panSamples;
    const oldest = newest + props.screenWidth * samplesPerPixel(props.view, props.screenWidth);
    const left = Math.max(0, toX(oldest));
    const right = Math.min(width, toX(newest));
    ctx.fillStyle = cssColor('--tt-scope-bg', '#0f1012');
    ctx.globalAlpha = 0.62;
    ctx.fillRect(0, 0, left, height);
    ctx.fillRect(right, 0, width - right, height);
    ctx.globalAlpha = 1;
    const text = cssColor('--tt-scope-text', '#e8e8e8');
    ctx.strokeStyle = text;
    ctx.lineWidth = 1.5;
    const bracket = (x: number, direction: number) => {
        ctx.beginPath();
        ctx.moveTo(x + direction * 5, 1);
        ctx.lineTo(x, 1);
        ctx.lineTo(x, height - 1);
        ctx.lineTo(x + direction * 5, height - 1);
        ctx.stroke();
    };
    bracket(Math.round(left) + 0.75, 1);
    bracket(Math.round(right) - 0.75, -1);
    if (props.markerFromRight !== undefined) {
        const x = toX(props.markerFromRight);
        ctx.fillStyle = cssColor('--tt-accent', '#ff7000');
        ctx.beginPath();
        ctx.moveTo(x - 4, 0);
        ctx.lineTo(x + 4, 0);
        ctx.lineTo(x, 6);
        ctx.closePath();
        ctx.fill();
    }
    if (!stretch.full) {
        // The whole memory as a faint line along the bottom, the part the strip shows bright on it
        const history = Math.max(1, props.history);
        const from = width - (stretch.newest + stretch.span) / history * width;
        const to = width - stretch.newest / history * width;
        const middle = (from + to) / 2;
        const half = Math.max(2, (to - from) / 2);
        ctx.fillStyle = text;
        ctx.globalAlpha = 0.3;
        ctx.fillRect(0, height - 2, width, 1);
        ctx.globalAlpha = 1;
        ctx.fillStyle = cssColor('--tt-accent', '#ff7000');
        ctx.fillRect(Math.max(0, Math.min(width - 2 * half, middle - half)), height - 3, 2 * half, 2);
    }
    ctx.restore();
}

export function MemoryOverview(props: MemoryOverviewProps) {
    const ref = useRef<HTMLDivElement>(null);
    // Canvases of the strip's own: one to draw each trace on (see drawTraces), one keeping the drawn traces
    const layer = useRef<HTMLCanvasElement>();
    const cache = useRef<TraceCache>();
    // The drag: of the bracketed part (offset: from the mouse to its middle), or of one bracket (`fixed`: where the
    // other bracket is, in samples from the newest sample; it stays there). clientX: where the mouse is
    const drag = useRef<{offset: number, edge?: 'oldest' | 'newest', fixed?: number, clientX: number} | undefined>();
    // The bracket under the mouse (it can be dragged)
    const [overEdge, setOverEdge] = useState<'oldest' | 'newest'>();
    // Drawn again after a drag (the stretch is fitted again then)
    const [, setDragEnded] = useState(0);
    const visible = props.screenWidth * samplesPerPixel(props.view, props.screenWidth);
    // The stretch, and the received samples it was last moved for
    const state = useRef<{stretch?: Stretch, ticks: number}>({ticks: props.totalTicks});
    {
        // Worked out while drawing, but only from what it was before (drawing twice gives the same)
        const added = props.totalTicks - state.current.ticks;
        state.current.ticks = props.totalTicks;
        let stretch = state.current.stretch;
        if (stretch && !stretch.full && added > 0 && props.view.panSamples > 0) {
            // The screen stays on its samples as new ones come in (Oscilloscope.tsx): so does the stretch
            stretch = {...stretch, newest: stretch.newest + added};
        }
        const stripWidth = ref.current?.clientWidth || props.screenWidth;
        if (!drag.current) {
            // The default view ("Reset view") gets the strip it has after a fresh start, whatever was shown before
            stretch = fitStretch(isDefaultView(props.view) ? undefined : stretch, props.view, visible, props.history,
                stripWidth);
        } else if (!stretch || stretch.full) {
            stretch = fullStretch(props.history);
        } else {
            stretch = {...stretch, newest: Math.max(0, Math.min(props.history - stretch.span, stretch.newest))};
        }
        state.current.stretch = stretch;
    }
    const stretchNow = () => state.current.stretch ?? fullStretch(props.history);
    const fromRightAt = (clientX: number) => {
        const rect = ref.current.getBoundingClientRect();
        const stretch = stretchNow();
        return stretch.newest + (rect.right - clientX) / Math.max(1, rect.width) * stretch.span;
    };
    /** The bracket at the mouse: the nearer one within reach */
    const edgeAt = (clientX: number): 'oldest' | 'newest' | undefined => {
        const rect = ref.current.getBoundingClientRect();
        const stretch = stretchNow();
        const toX = (fromRight: number) => rect.right - (fromRight - stretch.newest) / stretch.span * rect.width;
        const toOldest = Math.abs(clientX - Math.max(rect.left, toX(props.view.panSamples + visible)));
        const toNewest = Math.abs(clientX - Math.min(rect.right, toX(props.view.panSamples)));
        if (Math.min(toOldest, toNewest) > EDGE_GRAB) {
            return undefined;
        }
        return toOldest < toNewest ? 'oldest' : 'newest';
    };
    // The drag and the wheel run outside of drawing (the scroll timer, the wheel listener): they read the newest props
    // from here
    const latest = useRef(props);
    latest.current = props;
    const move = (clientX: number) => {
        const {view, screenWidth, history, setView} = latest.current;
        const shown = screenWidth * samplesPerPixel(view, screenWidth);
        const stretch = stretchNow();
        // The strip's ends; the bracketed part and the brackets stay between them (the stretch scrolls instead)
        const newestEnd = stretch.newest;
        const oldestEnd = Math.min(history, stretch.newest + stretch.span);
        const at = Math.max(newestEnd, Math.min(oldestEnd, fromRightAt(clientX)));
        const {edge, fixed, offset} = drag.current ?? {offset: 0};
        if (edge === 'oldest') {
            // The left bracket: the newest sample on the screen stays, the screen shows more or less time before it
            setView(viewOfSpan(fixed, Math.max(at, fixed), screenWidth, history, 'newest'));
        } else if (edge === 'newest') {
            setView(viewOfSpan(Math.min(at, fixed), fixed, screenWidth, history, 'oldest'));
        } else {
            const centre = fromRightAt(clientX) + offset;
            const lowest = newestEnd + shown / 2;
            const highest = oldestEnd - shown / 2;
            setView(centreOn(view, lowest <= highest ? Math.max(lowest, Math.min(highest, centre)) : centre,
                screenWidth, history));
        }
    };
    /**
     * How far (pixels) the drag pushes past an end of the stretch: positive at the older (left) end, negative at the
     * newer one; 0 where it doesn't or the stretch can't go further
     */
    const pushedPast = (clientX: number) => {
        const stretch = stretchNow();
        const {view, screenWidth, history} = latest.current;
        if (stretch.full || !drag.current || !ref.current) {
            return 0;
        }
        const rect = ref.current.getBoundingClientRect();
        const perSample = rect.width / stretch.span;
        const intoLeftZone = rect.left + END_ZONE_PX - clientX;
        const intoRightZone = clientX - (rect.right - END_ZONE_PX);
        const canOlder = stretch.newest + stretch.span < history;
        const canNewer = stretch.newest > 0;
        let push = 0;
        if (drag.current.edge === 'oldest') {
            push = canOlder && intoLeftZone > 0 ? intoLeftZone : 0;
        } else if (drag.current.edge === 'newest') {
            push = canNewer && intoRightZone > 0 ? -intoRightZone : 0;
        } else {
            const shown = screenWidth * samplesPerPixel(view, screenWidth);
            const centre = fromRightAt(clientX) + drag.current.offset;
            // Pixels the bracketed part would be past each end (negative: still inside)
            const pastOlder = (centre + shown / 2 - (stretch.newest + stretch.span)) * perSample;
            const pastNewer = (stretch.newest - (centre - shown / 2)) * perSample;
            if (canOlder && (pastOlder > 0 || (pastOlder > -1 && intoLeftZone > 0))) {
                push = Math.max(pastOlder, intoLeftZone);
            } else if (canNewer && (pastNewer > 0 || (pastNewer > -1 && intoRightZone > 0))) {
                push = -Math.max(pastNewer, intoRightZone);
            }
        }
        return Math.max(-MAX_PUSH_PX, Math.min(MAX_PUSH_PX, push));
    };
    /** One step of scrolling (or widening) the stretch while a drag pushes past its end */
    const pushingSince = useRef<number>();
    const scrollStep = (seconds: number, now: number) => {
        const current = drag.current;
        const stretch = stretchNow();
        const push = current ? pushedPast(current.clientX) : 0;
        if (!push || stretch.full) {
            pushingSince.current = undefined;
            return;
        }
        pushingSince.current = pushingSince.current ?? now;
        const speedUp = Math.min(MAX_SPEED_UP, Math.pow(2, (now - pushingSince.current) / 1000));
        const history = latest.current.history;
        // Widening already grows by a share of the stretch, so only scrolling speeds up
        const amount = Math.abs(push) * SCROLL_RATE * seconds * (current.edge ? 1 : speedUp);
        let next: Stretch;
        if (current.edge === 'oldest') {
            // Wider towards older samples; the newer end stays
            const span = Math.min(history - stretch.newest, stretch.span * (1 + amount));
            next = {full: false, newest: stretch.newest, span};
        } else if (current.edge === 'newest') {
            // Wider towards newer samples; the older end stays
            const oldestEnd = stretch.newest + stretch.span;
            const newest = Math.max(0, oldestEnd - stretch.span * (1 + amount));
            next = {full: false, newest, span: oldestEnd - newest};
        } else {
            const newest = stretch.newest + Math.sign(push) * amount * stretch.span;
            next = {...stretch, newest: Math.max(0, Math.min(history - stretch.span, newest))};
        }
        state.current.stretch = next.span >= history ? fullStretch(history) : next;
        move(current.clientX);
    };
    // The scroll timer runs while dragging (in the strip's own window: the scope may be popped out)
    const timer = useRef<number>();
    const startScrolling = () => {
        const view = ref.current?.ownerDocument.defaultView ?? window;
        let last = performance.now();
        const frame = (now: number) => {
            if (!drag.current) {
                timer.current = undefined;
                return;
            }
            scrollStep(Math.min(0.1, (now - last) / 1000), now);
            last = now;
            timer.current = view.requestAnimationFrame(frame);
        };
        if (timer.current === undefined) {
            timer.current = view.requestAnimationFrame(frame);
        }
    };
    const endDrag = () => {
        if (drag.current) {
            drag.current = undefined;
            setDragEnded((n) => n + 1);
        }
    };
    // The wheel listener is not passive (it has to stop the page from scrolling), so it is added by hand
    useEffect(() => {
        const element = ref.current;
        const onWheel = (ev: WheelEvent) => {
            ev.preventDefault();
            const {view, screenWidth, history, setView} = latest.current;
            const steps = (ev.deltaMode === 1 ? ev.deltaY * 33 : ev.deltaY) / 100;
            const x = sampleToX(fromRightAt(ev.clientX), screenWidth, view);
            const anchor = x >= 0 && x <= screenWidth ? x : screenWidth / 2;
            setView(zoomTime(view, Math.pow(1.25, steps), anchor, screenWidth, history));
        };
        element.addEventListener('wheel', onWheel, {passive: false});
        return () => element.removeEventListener('wheel', onWheel);
    }, []);
    const stretch = stretchNow();
    // At the UD3's fixed rate: the measured rate wobbles a little, and the times would jump with it
    const seconds = (samples: number) => samples / TELEMETRY_RATE;
    const part = stretch.full ? '' : `; the strip shows ${formatDuration(seconds(stretch.span))} of it`;
    const hint = `Memory: ${formatDuration(seconds(props.history))}${part}.`;
    const stripHint = overEdge ? 'Drag this bracket to show more or less time' : stretch.full ?
        'The whole memory; the bright part between the brackets is on the screen.' :
        'Part of the memory around the screen; the mark at the bottom shows where it lies.';
    return <div className={'tt-scope-memory'}>
        <Hint hint={hint}>
            <span className={'tt-scope-memory-label'}>
                <span className={'tt-scope-box-tag'}>M</span>
                <span className={'tt-mono'}>{formatDuration(seconds(props.history))}</span>
            </span>
        </Hint>
        <div
            ref={ref}
            className={'tt-scope-memory-strip'}
            aria-label={'Memory overview'}
            title={stripHint}
            style={overEdge ? {cursor: 'ew-resize'} : undefined}
            onPointerDown={(ev) => {
                if (ev.button !== 0) {
                    return;
                }
                const centre = props.view.panSamples + visible / 2;
                const at = fromRightAt(ev.clientX);
                const edge = edgeAt(ev.clientX);
                // A bracket: it follows the mouse, the other one stays. Else grabbing the bracketed part moves it from
                // where it was grabbed; elsewhere it jumps there
                drag.current = edge ? {
                    clientX: ev.clientX,
                    edge,
                    fixed: edge === 'oldest' ? props.view.panSamples : props.view.panSamples + visible,
                    offset: 0,
                } : {clientX: ev.clientX, offset: Math.abs(at - centre) <= visible / 2 ? centre - at : 0};
                try {
                    ref.current.setPointerCapture(ev.pointerId);
                } catch (_) {
                    // The drag still works while the mouse is over the strip
                }
                if (!edge) {
                    move(ev.clientX);
                }
                startScrolling();
                ev.preventDefault();
            }}
            onPointerMove={(ev) => {
                if (drag.current) {
                    drag.current.clientX = ev.clientX;
                    move(ev.clientX);
                } else {
                    const edge = edgeAt(ev.clientX);
                    if (edge !== overEdge) {
                        setOverEdge(edge);
                    }
                }
            }}
            onPointerLeave={() => !drag.current && setOverEdge(undefined)}
            onPointerUp={endDrag}
            onLostPointerCapture={endDrag}
        >
            <CanvasComponent
                render={(ctx, width, height) => {
                    if (ctx.canvas.width === 0 || ctx.canvas.height === 0) {
                        // Not shown (hidden tab)
                        return;
                    }
                    // In the strip's own window (the scope may be popped out)
                    const doc = ctx.canvas.ownerDocument;
                    layer.current = layer.current?.ownerDocument === doc ? layer.current : doc.createElement('canvas');
                    const shownStretch = stretchNow();
                    const key = traceKey(props, ctx.canvas.width, ctx.canvas.height, shownStretch.full);
                    const newestTick = props.totalTicks - shownStretch.newest;
                    let drawn = cache.current?.canvas.ownerDocument === doc ? cache.current : undefined;
                    // Drawn again only when new samples, a changed stretch or a longer memory move the traces by a
                    // pixel or more: so the strip costs about the same however long the memory is
                    const perPixel = shownStretch.span / Math.max(1, width);
                    const reusable = drawn && drawn.key === key &&
                        Math.abs(newestTick - drawn.newestTick) < perPixel &&
                        Math.abs(shownStretch.span - drawn.span) < perPixel;
                    if (!reusable) {
                        drawn = drawn ?? {canvas: doc.createElement('canvas'), key: '', newestTick: 0, span: 0};
                        drawn.canvas.width = ctx.canvas.width;
                        drawn.canvas.height = ctx.canvas.height;
                        const target = drawn.canvas.getContext('2d');
                        drawTraces(target, width, height, props, shownStretch, layer.current);
                        drawn.key = key;
                        drawn.newestTick = newestTick;
                        drawn.span = shownStretch.span;
                        cache.current = drawn;
                    }
                    ctx.save();
                    ctx.resetTransform();
                    // Moved by what came in since (less than a pixel)
                    const shift = (drawn.newestTick - newestTick) / shownStretch.span * ctx.canvas.width;
                    ctx.drawImage(drawn.canvas, shift, 0);
                    ctx.restore();
                    drawFrame(ctx, width, height, props, shownStretch);
                }}
                renderDeps={[props, stretch.newest, stretch.span]}
            />
        </div>
    </div>;
}
