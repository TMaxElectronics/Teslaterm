import React, {CSSProperties, useContext, useEffect, useRef, useState} from "react";
import {Button} from "react-bootstrap";
import DropdownMenu from "react-bootstrap/DropdownMenu";
import {createPortal} from "react-dom";
import {OverlayContainerContext} from "./PopOutWindow";

export interface DropdownProps {
    children: React.ReactNode;
    title: React.ReactNode;
    style?: CSSProperties;
    // Bootstrap button variant of the toggle, defaults to "primary"
    variant?: string;
    className?: string;
    menuClassName?: string;
    // Minimum width of the menu in pixels (it is never narrower than the toggle button)
    menuMinWidth?: number;
    // Tallest the menu gets (if the window has the room), default 340 px; the rest scrolls
    menuMaxHeight?: number;
    disabled?: boolean;
    ariaLabel?: string;
}

/**
 * A dropdown that renders its menu in a body portal.
 *
 * The application uses several panels with their own stacking contexts and
 * overflow clipping (scope panels, scrollable sliders, Allotment panes).
 * Keeping the menu inside such a panel makes it open behind or get clipped by
 * the panel. A fixed portal keeps the menu above the whole UI while preserving
 * the lightweight custom toggle behavior. In a pop-out window (PopOutWindow) the menu opens in that window.
 */
export function TTDropdown(props: DropdownProps) {
    const [shown, setShown] = useState(false);
    const buttonRef = useRef<HTMLButtonElement>();
    const menuRef = useRef<HTMLDivElement>();
    const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
    // The window the button is in: the main window or a pop-out
    const container = useContext(OverlayContainerContext) ?? document.body;
    const doc = container.ownerDocument;
    const win = doc.defaultView ?? window;

    const placeMenu = () => {
        if (!buttonRef.current) {
            return;
        }
        const rect = buttonRef.current.getBoundingClientRect();
        const width = Math.max(rect.width, props.menuMinWidth ?? 190);
        const cap = Math.min(props.menuMaxHeight ?? 340, Math.max(160, win.innerHeight - 16));
        // Below the button if the menu (its real height once drawn) fits there or there is more room than above;
        // otherwise above it. Never taller than the room on its side: the rest scrolls
        const content = menuRef.current?.firstElementChild as HTMLElement | null;
        const wanted = Math.min(cap, content ? content.scrollHeight + 2 : 240);
        const below = win.innerHeight - rect.bottom - 12;
        const above = rect.top - 12;
        let top: number;
        let maxHeight: number;
        if (wanted <= below || below >= above) {
            top = rect.bottom + 4;
            maxHeight = Math.min(cap, Math.max(120, below));
        } else {
            maxHeight = Math.min(cap, above);
            top = Math.max(8, rect.top - 4 - Math.min(wanted, maxHeight));
        }
        // The menu can be wider than its minimum (long entries): keep the real width inside the window
        const shownWidth = Math.max(width, menuRef.current?.offsetWidth ?? 0);
        const left = Math.min(Math.max(8, rect.left), Math.max(8, win.innerWidth - shownWidth - 8));
        setMenuStyle({
            left,
            maxHeight,
            minWidth: width,
            top,
            zIndex: 2147483000,
        });
    };

    useEffect(() => {
        if (!shown) {
            return;
        }
        placeMenu();
        const onPointerDown = (ev: MouseEvent) => {
            const target = ev.target as Node;
            if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) {
                return;
            }
            setShown(false);
        };
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                setShown(false);
            }
        };
        const onViewportChange = () => placeMenu();
        // The menu's width is only known once it is in the page, and changes when a submenu opens
        const ResizeObs = (win as Window & typeof globalThis).ResizeObserver;
        const sizeWatch = menuRef.current && ResizeObs ? new ResizeObs(() => placeMenu()) : undefined;
        sizeWatch?.observe(menuRef.current);
        if (menuRef.current?.firstElementChild) {
            sizeWatch?.observe(menuRef.current.firstElementChild);
        }
        doc.addEventListener('mousedown', onPointerDown);
        doc.addEventListener('keydown', onKeyDown);
        win.addEventListener('resize', onViewportChange);
        win.addEventListener('scroll', onViewportChange, true);
        return () => {
            sizeWatch?.disconnect();
            doc.removeEventListener('mousedown', onPointerDown);
            doc.removeEventListener('keydown', onKeyDown);
            win.removeEventListener('resize', onViewportChange);
            win.removeEventListener('scroll', onViewportChange, true);
        };
    }, [shown, doc, win]);

    const menu = shown && createPortal(
        <div
            ref={menuRef}
            className={'tt-dropdown-portal ' + (props.menuClassName || '')}
            style={{
                position: 'fixed',
                ...menuStyle,
            }}
        >
            <DropdownMenu
                show={true}
                onClick={() => setShown(false)}
                style={{display: 'block', maxHeight: menuStyle.maxHeight, position: 'static', width: '100%'}}
            >
                {props.children}
            </DropdownMenu>
        </div>,
        container,
    );

    return <>
        <div className={'dropdown' + (shown ? ' show' : '')}>
            <Button
                ref={buttonRef}
                onClick={() => setShown(!shown)}
                className={'dropdown-toggle ' + (props.className || '')}
                variant={props.variant || 'primary'}
                aria-expanded={shown}
                aria-label={props.ariaLabel}
                disabled={props.disabled}
                style={props.style}
            >
                {props.title}
            </Button>
        </div>
        {menu}
    </>;
}
