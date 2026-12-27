import React, {useContext} from "react";
import {PopOutContext} from "./PopOutWindow";
import {Hint, Icon} from "./TTWidgets";

/** "Always on top" for the pop-out window it is in; shows nothing in the main window */
export function AlwaysOnTopButton() {
    const popOut = useContext(PopOutContext);
    if (!popOut) {
        return null;
    }
    return <Hint hint={popOut.onTop ? 'Always on top is on; click to turn it off.' :
        'Always on top: keep this window in front of all other windows.'}>
        <button
            type={'button'}
            className={'tt-chip-btn' + (popOut.onTop ? ' tt-chip-btn-accent' : '')}
            aria-pressed={popOut.onTop}
            onClick={() => popOut.setOnTop(!popOut.onTop)}
        ><Icon name={'front'}/> On top</button>
    </Hint>;
}

/** Small bar at the top of a pop-out window that has no header of its own (scope, console) */
export function PopOutBar(props: {onDock: () => any}) {
    return <div className={'tt-popout-bar'}>
        <AlwaysOnTopButton/>
        <Hint hint={'Back into the main window'}>
            <button type={'button'} className={'tt-chip-btn'} onClick={props.onDock}>
                <Icon name={'box-arrow-in-down-left'}/> Dock
            </button>
        </Hint>
    </div>;
}
