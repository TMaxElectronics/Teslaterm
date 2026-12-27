import React, {useEffect, useRef} from "react";
import {CoilID} from "../../common/constants";
import {
    describeFibernetFirmware,
    describeFirmware,
    describeHardware,
    FirmwareNoticeLine,
} from "../../common/UpdateTypes";
import {StickyToast, StickyToastAction} from "../control/Toasts";
import {Hint, Icon, IconButton} from "../TTWidgets";
import {updateActions, useUpdateState} from "./UpdateStore";

/*
 * The update notices, top right where the passing messages show up (children of <Toasts>). They stay until answered.
 * - Firmware: one notice once the session's coils are connected, listing the UD3s with something pending.
 * - Teslaterm: one notice per start if a newer release exists.
 * Nothing is downloaded, flashed or disconnected by showing them.
 */

const WHERE_TO_UNDO = ' (undo under "Updates and versions" in the top bar menu).';

function lineIcon(line: FirmwareNoticeLine) {
    return line.kind === 'update' ? 'arrow-up-circle-fill' : 'info-circle';
}

export interface FirmwareNoticeProps {
    // Show mode: nothing pops up during a show (the notice appears when show mode ends)
    hidden: boolean;
    // One line for the alarm log when the notice appears
    log: (text: string) => any;
    // "Close session and update firmware" (asks first)
    closeSessionAndUpdate: () => any;
    // The notice about the firmware of the Fibernets (network interfaces) instead of the UD3s'. The same rules and
    // buttons; its choices are remembered apart from the UD3's
    fibernet?: boolean;
}

export function FirmwareUpdateNotice(props: FirmwareNoticeProps) {
    const state = useUpdateState();
    const fibernet = !!props.fibernet;
    const pending = fibernet ? state?.fibernetNotice : state?.firmwareNotice;
    const notice = props.hidden ? undefined : pending;
    // Logged and reported once per notice (not again when a UD3 is taken off the list)
    const reported = useRef(new Set<string>());
    useEffect(() => {
        if (notice) {
            const fresh = notice.lines.filter((line) => !reported.current.has(`${notice.version} ${line.key}`));
            if (fresh.length > 0) {
                fresh.forEach((line) => reported.current.add(`${notice.version} ${line.key}`));
                props.log((fibernet ? 'Fibernet firmware: ' : 'Firmware: ') + fresh.map((line) => line.text).join('. '));
                if (fibernet) {
                    updateActions.fibernetNoticeShown();
                } else {
                    updateActions.firmwareNoticeShown();
                }
            }
        } else if (!pending) {
            reported.current.clear();
        }
    }, [notice, pending]);
    if (!notice) {
        return null;
    }
    const anyUpdate = notice.lines.some((line) => line.kind === 'update');
    const onlyCustom = notice.lines.every((line) => line.kind === 'newerBase');
    const single = notice.lines.length === 1;
    // "UD3" or "Fibernet" in the texts
    const device = fibernet ? 'Fibernet' : 'UD3';
    const dismiss = (key: string) => fibernet ? updateActions.dismissFibernet(key) : updateActions.dismissUD3(key);
    const notFor = (name: string) => fibernet ?
        `No more Fibernet release notices for the Fibernet of ${name}${WHERE_TO_UNDO}` :
        `No more firmware release notices for ${name}${WHERE_TO_UNDO}`;
    const actions: StickyToastAction[] = [];
    if (!onlyCustom) {
        actions.push({
            hint: `Disconnects all coils and opens the firmware update window with release ${notice.version}.`,
            icon: 'cpu',
            label: fibernet ? 'Close session and update Fibernet' : 'Close session and update firmware',
            onClick: props.closeSessionAndUpdate,
            primary: anyUpdate,
        });
    }
    actions.push({
        hint: 'Closes this until the next session',
        label: 'Later',
        onClick: fibernet ? updateActions.fibernetLater : updateActions.firmwareLater,
    });
    if (single) {
        actions.push({
            hint: notFor(notice.lines[0].name),
            label: `Not for this ${device}`,
            onClick: () => dismiss(notice.lines[0].key),
        });
    }
    actions.push({
        hint: `No more notices for ${fibernet ? 'Fibernet release' : 'release'} ${notice.version}${WHERE_TO_UNDO}`,
        label: 'Ignore this version',
        onClick: fibernet ? updateActions.skipFibernet : updateActions.skipFirmware,
    });
    return <StickyToast
        title={fibernet ?
            (anyUpdate ? 'Fibernet firmware update available' : 'Fibernet firmware information') :
            (anyUpdate ? 'Firmware update available' : 'Firmware information')}
        icon={anyUpdate ? 'arrow-up-circle-fill' : 'info-circle'}
        quiet={!anyUpdate}
        actions={actions}
    >
        {fibernet && <div className={'tt-update-note tt-update-note-top'}>
            Fibernet is the network interface between this computer and the UD3. It has its own firmware.
        </div>}
        <ul className={'tt-update-lines'}>
            {notice.lines.map((line) => <li key={line.key} className={`tt-update-line tt-update-line-${line.kind}`}>
                <Icon name={lineIcon(line)} className={'tt-update-line-icon'}/>
                <span className={'tt-update-line-text'}>{line.text}</span>
                {!single && <IconButton
                    icon={'bell-slash'}
                    hint={notFor(line.name)}
                    label={`Not for ${line.name}`}
                    onClick={() => dismiss(line.key)}
                />}
            </li>)}
        </ul>
        {notice.lines.some((line) => line.kind === 'newerBase') && <div className={'tt-update-note'}>
            Custom firmware is your own build: this is only for information, in case you want to bring it up to
            date with the new release.
        </div>}
    </StickyToast>;
}

/** "Teslaterm X.Y.Z is available". hidden: show mode */
export function AppUpdateNotice(props: {hidden?: boolean}) {
    const state = useUpdateState();
    const release = props.hidden ? undefined : state?.appNotice;
    if (!release) {
        return null;
    }
    return <StickyToast
        title={`Teslaterm ${release.version} is available`}
        icon={'arrow-up-circle-fill'}
        actions={[
            {
                hint: `Opens the release's page on github.com (${state.appRepo}) in your web browser.`,
                icon: 'box-arrow-up-right',
                label: 'Open release page',
                onClick: updateActions.openAppRelease,
                primary: true,
            },
            {hint: 'Closes this until Teslaterm is started again', label: 'Later', onClick: updateActions.appLater},
            {
                hint: `No more notices for Teslaterm ${release.version}${WHERE_TO_UNDO}`,
                label: 'Skip this version',
                onClick: updateActions.skipApp,
            },
        ]}
    >
        You are using Teslaterm {state.appVersion}.
    </StickyToast>;
}

/**
 * "A newer UD3 release is out for the simulator": only for a simulator Teslaterm built from a release, and only on
 * the connect screen (no simulated coil is running there)
 */
export function SimUpdateNotice() {
    const state = useUpdateState();
    const notice = state?.simNotice;
    if (!notice) {
        return null;
    }
    return <StickyToast
        title={'Simulator update available'}
        icon={'arrow-up-circle-fill'}
        actions={[
            {
                hint: `Downloads UD3 firmware ${notice.latest} and builds the simulator from it.`,
                icon: 'download',
                label: 'Update the simulator',
                onClick: updateActions.updateSim,
                primary: true,
            },
            {hint: 'Closes this until Teslaterm is started again', label: 'Later', onClick: updateActions.simLater},
            {
                hint: `No more simulator notices for release ${notice.latest}${WHERE_TO_UNDO}`,
                label: 'Skip this version',
                onClick: updateActions.skipSim,
            },
        ]}
    >
        The simulator for "Simulated Coil" was built from UD3 firmware {notice.built}. Release {notice.latest} is
        out. Do you want to update it?
    </StickyToast>;
}

/** Hover explanation with what a coil's UD3 reports about its firmware and hardware (around the coil's name) */
export function CoilVersionHint(props: {coil: CoilID, children: React.ReactNode}) {
    const state = useUpdateState();
    const info = state?.coils.find((coil) => coil.coil === props.coil);
    // The coil's network interface, if it has one that answers (also while the UD3 doesn't)
    const fibernet = state?.fibernets.find((candidate) => candidate.coil === props.coil);
    if (!fibernet && (!info || !info.connected)) {
        return <>{props.children}</>;
    }
    return <Hint
        placement={'bottom'}
        hint={<>
            {info?.connected && <>
                {describeFirmware(info.version)}<br/>
                {describeHardware(info.version)}
            </>}
            {info?.connected && fibernet && <br/>}
            {fibernet && <>Network interface: {describeFibernetFirmware(fibernet.version)}</>}
        </>}
    >
        {props.children}
    </Hint>;
}
