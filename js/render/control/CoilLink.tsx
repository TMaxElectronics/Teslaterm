import React, {useContext} from "react";
import {CoilInfo, isConnected} from "./CoilModel";
import {ScreenModel} from "./ScreenModel";

/*
 * Controls that need the coil (they send to it) are greyed out and don't react while its connection is lost: they sit
 * inside a CoilLinkZone. Its <fieldset disabled> switches off the buttons, inputs and selects in it; the faders, knobs
 * and hold buttons of Controls.tsx read the context below. Controls that don't need the coil (volume, mute, keep off,
 * reconnect, ...) stay outside a zone. Everything is back by itself once the coil is connected again.
 */

const LinkLost = React.createContext(false);

/** True inside a CoilLinkZone of a coil without connection */
export function useLinkLost() {
    return useContext(LinkLost);
}

/** The coil can't take commands: not connected, and not simulated from cached settings (that one plays on the PC) */
export function coilLinkLost(model: ScreenModel, coil: CoilInfo) {
    return !isConnected(coil) && !model.preview.sync.simulated.includes(coil.id);
}

/** Wraps controls that send to the coil; display: contents, so the layout doesn't change */
export function CoilLinkZone(props: {lost: boolean, children: React.ReactNode}) {
    const lost = useLinkLost() || props.lost;
    return <LinkLost.Provider value={lost}>
        <fieldset className={'tt-link-zone'} disabled={lost}>{props.children}</fieldset>
    </LinkLost.Provider>;
}
