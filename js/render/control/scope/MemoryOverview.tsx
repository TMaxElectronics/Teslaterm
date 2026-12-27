import React, {useEffect, useRef, useState} from "react";
import {Hint} from "../../TTWidgets";
import {CanvasComponent} from "./CanvasComponent";
import {RAW_SECONDS, TELEMETRY_RATE} from "./ScopeMemory";
import {centreOn, samplesPerPixel, sampleToX, ScopeView, viewOfSpan, zoomTime} from "./ScopeView";
import {BASE_DIVISIONS, cssColor, OscilloscopeTrace} from "./Trace";
import {ChunkedLine} from "./Traces";
import {formatDuration} from "./Trigger";

/*
 * The whole sample memory as a thin strip above the screen (as bench scopes show their memory): every channel squeezed
 * to the strip's width, the part on the screen bright between brackets, the rest dimmed. Click or drag in it to move
 * the screen there; drag a bracket to change how much time the screen shows (the other bracket stays). The mouse wheel
 * over it zooms in time only (also with Ctrl or Shift held, which do other things in the picture): about the time under
 * the mouse when that is on the screen, else about the middle of the screen.
 */

// How close (pixels) the mouse has to be to a bracket to grab it
const EDGE_GRAB = 5;

export interface MemoryOverviewProps {
    traces: OscilloscopeTrace[];
    view: ScopeView;
    // Width of the screen in pixels (the view is in samples per screen pixel)
    screenWidth: number;
    // Samples in the memory
    history: number;
    setView: (view: ScopeView) => void;
    markerFromRight?: number;
    // Where the scope was stopped and started again (ScopeStore.gaps): the traces are not joined across it
    gaps?: number[];
}

/**
 * layer: a canvas of the strip's own, to draw each trace on before it goes onto the strip. The traces are a little
 * transparent, and their lines are stroked in pieces (ChunkedLine, for speed) whose ends lie on top of each other:
 * drawn opaque on the layer and copied to the strip with the transparency, each trace looks like one line.
 */
function draw(
    target: CanvasRenderingContext2D, width: number, height: number, props: MemoryOverviewProps, layer: HTMLCanvasElement,
) {
    const history = Math.max(1, props.history);
    const toX = (fromRight: number) => width - fromRight / history * width;
    const canvas = target.canvas;
    if (canvas.width === 0 || canvas.height === 0) {
        // Not shown (hidden tab)
        return;
    }
    if (layer.width !== canvas.width || layer.height !== canvas.height) {
        layer.width = canvas.width;
        layer.height = canvas.height;
    }
    const ctx = layer.getContext('2d');
    target.save();
    for (const trace of props.traces) {
        ctx.setTransform(target.getTransform());
        ctx.clearRect(0, 0, width, height);
        // Always the channel's full range, whatever scale the screen shows
        const span = trace.config.basePerDiv * BASE_DIVISIONS || 1;
        const y = (value: number) => {
            const relative = (value - trace.config.baseOffset) / span;
            return height - 2 - Math.max(0, Math.min(1, relative)) * (height - 4);
        };
        ctx.strokeStyle = trace.config.wavecolor;
        ctx.lineWidth = 1;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const line = new ChunkedLine(ctx);
        let lastNewer: number | undefined;
        for (let x = width; x >= 0; --x) {
            const newer = Math.max(0, Math.round((width - x) / width * history));
            const older = Math.max(newer, Math.round((width - x + 1) / width * history) - 1);
            if (newer >= trace.history) {
                break;
            }
            const stats = trace.spanFromRight(newer, older);
            if (!stats) {
                continue;
            }
            if (lastNewer !== undefined && props.gaps?.some((gap) => gap > lastNewer && gap <= newer)) {
                line.breakLine();
            }
            lastNewer = newer;
            line.point(x, y(stats.max));
            if (stats.min !== stats.max) {
                line.point(x, y(stats.min));
            }
        }
        line.finish();
        // The trace onto the strip, pixel for pixel
        target.save();
        target.resetTransform();
        target.globalAlpha = 0.85;
        target.drawImage(layer, 0, 0);
        target.restore();
    }
    drawFrame(target, width, height, props, toX);
    target.restore();
}

/** The part on the screen between brackets, the rest dimmed; the trigger point */
function drawFrame(
    ctx: CanvasRenderingContext2D, width: number, height: number, props: MemoryOverviewProps,
    toX: (fromRight: number) => number,
) {
    ctx.save();
    // The part on the screen: bright between brackets, the rest dimmed
    const newest = props.view.panSamples;
    const oldest = newest + props.screenWidth * samplesPerPixel(props.view, props.screenWidth);
    const left = Math.max(0, toX(oldest));
    const right = Math.min(width, toX(newest));
    ctx.fillStyle = cssColor('--tt-scope-bg', '#0f1012');
    ctx.globalAlpha = 0.62;
    ctx.fillRect(0, 0, left, height);
    ctx.fillRect(right, 0, width - right, height);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = cssColor('--tt-scope-text', '#e8e8e8');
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
    ctx.restore();
}

export function MemoryOverview(props: MemoryOverviewProps) {
    const ref = useRef<HTMLDivElement>(null);
    // Canvas the traces are drawn on one by one (see draw)
    const layer = useRef<HTMLCanvasElement>();
    // The drag: of the bracketed part (offset: from the mouse to its middle), or of one bracket (`fixed`: where the
    // other bracket is, in samples from the newest sample; it stays there)
    const drag = useRef<{offset: number, edge?: 'oldest' | 'newest', fixed?: number} | undefined>();
    // The bracket under the mouse (it can be dragged)
    const [overEdge, setOverEdge] = useState<'oldest' | 'newest'>();
    const fromRightAt = (clientX: number) => {
        const rect = ref.current.getBoundingClientRect();
        return (rect.right - clientX) / Math.max(1, rect.width) * Math.max(1, props.history);
    };
    const visible = props.screenWidth * samplesPerPixel(props.view, props.screenWidth);
    /** The bracket at the mouse: the nearer one within reach */
    const edgeAt = (clientX: number): 'oldest' | 'newest' | undefined => {
        const rect = ref.current.getBoundingClientRect();
        const toX = (fromRight: number) => rect.right - fromRight / Math.max(1, props.history) * rect.width;
        const toOldest = Math.abs(clientX - Math.max(rect.left, toX(props.view.panSamples + visible)));
        const toNewest = Math.abs(clientX - Math.min(rect.right, toX(props.view.panSamples)));
        if (Math.min(toOldest, toNewest) > EDGE_GRAB) {
            return undefined;
        }
        return toOldest < toNewest ? 'oldest' : 'newest';
    };
    const move = (clientX: number) => {
        const at = Math.max(0, Math.min(props.history, fromRightAt(clientX)));
        const {edge, fixed, offset} = drag.current ?? {offset: 0};
        if (edge === 'oldest') {
            // The left bracket: the newest sample on the screen stays, the screen shows more or less time before it
            props.setView(viewOfSpan(fixed, Math.max(at, fixed), props.screenWidth, props.history, 'newest'));
        } else if (edge === 'newest') {
            props.setView(viewOfSpan(Math.min(at, fixed), fixed, props.screenWidth, props.history, 'oldest'));
        } else {
            props.setView(centreOn(props.view, fromRightAt(clientX) + offset, props.screenWidth, props.history));
        }
    };
    // The wheel listener is not passive (it has to stop the page from scrolling), so it is added by hand and reads
    // the newest props from here
    const latest = useRef(props);
    latest.current = props;
    useEffect(() => {
        const element = ref.current;
        const onWheel = (ev: WheelEvent) => {
            ev.preventDefault();
            const {view, screenWidth, history, setView} = latest.current;
            const rect = element.getBoundingClientRect();
            const steps = (ev.deltaMode === 1 ? ev.deltaY * 33 : ev.deltaY) / 100;
            const under = (rect.right - ev.clientX) / Math.max(1, rect.width) * Math.max(1, history);
            const x = sampleToX(under, screenWidth, view);
            const anchor = x >= 0 && x <= screenWidth ? x : screenWidth / 2;
            setView(zoomTime(view, Math.pow(1.25, steps), anchor, screenWidth, history));
        };
        element.addEventListener('wheel', onWheel, {passive: false});
        return () => element.removeEventListener('wheel', onWheel);
    }, []);
    // At the UD3's fixed rate: the measured rate wobbles a little, and the times would jump with it
    const seconds = (samples: number) => samples / TELEMETRY_RATE;
    const hint = `Memory: ${formatDuration(seconds(props.history))} (${props.history} samples per channel). ` +
        `The newest ${formatDuration(RAW_SECONDS)} are kept at full resolution, older values as the lowest ` +
        'and highest value of every 16 samples, so no peak is lost. The bright part between the brackets is on the ' +
        'screen: click or drag in the strip to move there, drag a bracket to show more or less time. The mouse ' +
        'wheel over the strip zooms in time (a shorter or longer time on the screen), never a channel\'s height, ' +
        'also with Ctrl held.';
    const stripHint = overEdge ?
        'Drag this bracket left or right: the screen shows more or less time (the other bracket stays where it is)' :
        'The whole memory; the bright part between the brackets is on the screen. Click or drag: move the screen ' +
        'there · Drag a bracket: show more or less time · Mouse wheel: zoom in time only (also with Ctrl held)';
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
                drag.current = edge ?
                    {edge, fixed: edge === 'oldest' ? props.view.panSamples : props.view.panSamples + visible, offset: 0} :
                    {offset: Math.abs(at - centre) <= visible / 2 ? centre - at : 0};
                try {
                    ref.current.setPointerCapture(ev.pointerId);
                } catch (_) {
                    // The drag still works while the mouse is over the strip
                }
                if (!edge) {
                    move(ev.clientX);
                }
                ev.preventDefault();
            }}
            onPointerMove={(ev) => {
                if (drag.current) {
                    move(ev.clientX);
                } else {
                    const edge = edgeAt(ev.clientX);
                    if (edge !== overEdge) {
                        setOverEdge(edge);
                    }
                }
            }}
            onPointerLeave={() => !drag.current && setOverEdge(undefined)}
            onPointerUp={() => drag.current = undefined}
            onLostPointerCapture={() => drag.current = undefined}
        >
            <CanvasComponent
                render={(ctx, width, height) => {
                    // In the strip's own window (the scope may be popped out)
                    layer.current = layer.current?.ownerDocument === ctx.canvas.ownerDocument ? layer.current :
                        ctx.canvas.ownerDocument.createElement('canvas');
                    draw(ctx, width, height, props, layer.current);
                }}
                renderDeps={[props]}
            />
        </div>
    </div>;
}
