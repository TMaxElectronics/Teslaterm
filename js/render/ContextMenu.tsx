import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {Placement} from "react-bootstrap/types";
import {Hint, Icon} from "./TTWidgets";

/*
 * A right-click menu: a list of entries at the click position, in the look of the app's dropdown menus (the same as
 * the track menu of the Music tab). Escape, a click outside or the window losing focus close it; it is moved to stay
 * inside the window. Only the element that opens it suppresses the browser's own menu (see openContextMenu).
 */

export interface ContextMenuItem {
    kind?: 'item';
    label: string;
    icon?: string;
    // Hover hint in plain words: what the item does
    hint?: string;
    // Greyed out; the hint says why (e.g. "Select a block first")
    disabled?: boolean;
    disabledHint?: string;
    // Shown on the right, e.g. "Del"
    shortcut?: string;
    danger?: boolean;
    onSelect: () => any;
}

/** Entries that open in place below their name (clicking the name keeps the menu open), like "Color theme" in ⋯ */
export interface ContextMenuSubmenu {
    kind: 'submenu';
    label: string;
    icon?: string;
    hint?: string;
    entries: ContextMenuItem[];
}

export type ContextMenuEntry = ContextMenuItem | ContextMenuSubmenu | {kind: 'header', label: string} |
    {kind: 'divider'};

export interface ContextMenuAt {
    x: number;
    y: number;
}

export interface ContextMenuState extends ContextMenuAt {
    entries: ContextMenuEntry[];
}

/** For an onContextMenu handler: no browser menu here, and where ours opens (window coordinates) */
export function openContextMenu(ev: React.MouseEvent, entries: ContextMenuEntry[]): ContextMenuState {
    ev.preventDefault();
    ev.stopPropagation();
    return {entries, x: ev.clientX, y: ev.clientY};
}

const MARGIN = 4;

export function ContextMenu(props: {at: ContextMenuAt, entries: ContextMenuEntry[], close: () => any,
    // Accessible name of the menu
    label?: string}) {
    const {at} = props;
    const menu = useRef<HTMLDivElement>(null);
    // Keep the menu on the screen: measured once it is drawn, then moved up / left as far as needed (from the click
    // position, so it doesn't move further on every render)
    const [shift, setShift] = useState({x: 0, y: 0});
    // A submenu opening in place makes the menu taller: measure again then
    const [, setResized] = useState(0);
    useEffect(() => {
        const watch = menu.current && window.ResizeObserver ?
            new ResizeObserver(() => setResized((n) => n + 1)) : undefined;
        watch?.observe(menu.current);
        return () => watch?.disconnect();
    }, []);
    useLayoutEffect(() => {
        const box = menu.current?.getBoundingClientRect();
        if (!box) {
            return;
        }
        const x = Math.max(-at.x, Math.min(0, window.innerWidth - MARGIN - (at.x + box.width)));
        const y = Math.max(-at.y, Math.min(0, window.innerHeight - MARGIN - (at.y + box.height)));
        if (x !== shift.x || y !== shift.y) {
            setShift({x, y});
        }
    });
    const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('button.dropdown-item:not(:disabled)')
        ?? [])];
    useEffect(() => {
        // Keyboard: the menu has the focus (not an item: that would show its hint at once), arrows move to the items,
        // Enter picks one
        menu.current?.focus({preventScroll: true});
        const close = () => props.close();
        const onDown = (ev: MouseEvent) => {
            if (!menu.current?.contains(ev.target as Node)) {
                props.close();
            }
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                props.close();
            } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                ev.preventDefault();
                const list = items();
                const index = list.indexOf(document.activeElement as HTMLButtonElement);
                const next = ev.key === 'ArrowDown' ? index + 1 : index - 1;
                list[(next + list.length) % list.length]?.focus();
            }
        };
        window.addEventListener('mousedown', onDown, true);
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('blur', close);
        window.addEventListener('resize', close);
        return () => {
            window.removeEventListener('mousedown', onDown, true);
            window.removeEventListener('keydown', onKey, true);
            window.removeEventListener('blur', close);
            window.removeEventListener('resize', close);
        };
    }, []);
    // Hints open on the side with more room
    const hintSide = at.x + shift.x > window.innerWidth / 2 ? 'left' : 'right';
    const style: React.CSSProperties = {
        left: Math.max(0, at.x + shift.x),
        top: Math.max(0, at.y + shift.y),
    };
    return <div ref={menu} className={'dropdown-menu show tt-context-menu tt-entry-menu'} style={style} role={'menu'}
        tabIndex={-1} aria-label={props.label} onContextMenu={(ev) => ev.preventDefault()}>
        <MenuEntries entries={props.entries} close={props.close} hintSide={hintSide}/>
    </div>;
}

function MenuItem(props: {entry: ContextMenuItem, close: () => any, hintSide: Placement}) {
    const {entry} = props;
    const button = <button type={'button'} role={'menuitem'} disabled={entry.disabled}
        className={'dropdown-item' + (entry.danger && !entry.disabled ? ' tt-danger-item' : '')}
        onClick={() => {
            props.close();
            entry.onSelect();
        }}>
        {entry.icon && <Icon name={entry.icon}/>}
        <span className={'tt-context-menu-label'}>{entry.label}</span>
        {entry.shortcut && <span className={'tt-shortcut'}>{entry.shortcut}</span>}
    </button>;
    const hint = entry.disabled ? entry.disabledHint ?? entry.hint : entry.hint;
    return <Hint hint={hint} placement={props.hintSide}>{button}</Hint>;
}

function Submenu(props: {entry: ContextMenuSubmenu, close: () => any, hintSide: Placement}) {
    const [open, setOpen] = useState(false);
    const {entry} = props;
    return <>
        <Hint hint={entry.hint} placement={props.hintSide}>
            <button type={'button'} role={'menuitem'} aria-expanded={open}
                className={'dropdown-item tt-submenu-toggle'}
                onClick={(ev) => {
                    // Opens in place: the menu stays open (a dropdown closes on clicks that reach it)
                    ev.stopPropagation();
                    setOpen(!open);
                }}>
                {entry.icon && <Icon name={entry.icon}/>}
                <span className={'tt-context-menu-label'}>{entry.label}</span>
                <Icon name={open ? 'chevron-down' : 'chevron-right'} className={'tt-submenu-chevron'}/>
            </button>
        </Hint>
        {open && <div className={'tt-submenu'} role={'group'} aria-label={entry.label}>
            {entry.entries.map((item, i) => <MenuItem key={i} entry={item} close={props.close}
                hintSide={props.hintSide}/>)}
        </div>}
    </>;
}

/**
 * The entries of a menu in the look of ContextMenu: also for a TTDropdown (menuClassName 'tt-entry-menu'), so a toolbar
 * menu and a right-click menu with the same entries look and behave the same. close: called before an item's onSelect
 * (a TTDropdown closes by itself)
 */
export function MenuEntries(props: {entries: ContextMenuEntry[], close?: () => any, hintSide?: Placement}) {
    const close = props.close ?? (() => undefined);
    const hintSide = props.hintSide ?? 'right';
    return <>
        {props.entries.map((entry, i) => {
            if (entry.kind === 'divider') {
                return <div key={i} className={'dropdown-divider'}/>;
            } else if (entry.kind === 'header') {
                return <div key={i} className={'dropdown-header'}>{entry.label}</div>;
            } else if (entry.kind === 'submenu') {
                return <Submenu key={i} entry={entry} close={close} hintSide={hintSide}/>;
            }
            return <MenuItem key={i} entry={entry} close={close} hintSide={hintSide}/>;
        })}
    </>;
}
