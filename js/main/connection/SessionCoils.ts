import {CoilID, isSimulatorType, UD3ConnectionType} from "../../common/constants";
import {ConnectionTarget} from "../../common/ConnectionConfig";
import {CachedCoil, CoilMixerState, CoilSettings} from "../../common/UIConfig";
import {CoilIdentity} from "../SavedCoilData";

/*
 * What Teslaterm knows about each coil while it runs, by connection: never by the UD3's name or ID, so two coils can't
 * get in each other's way whatever they report. A coil that drops, or is disconnected and connected again in its tab,
 * keeps its number (CoilID) and with it its SessionCoil. After "back to the connect screen" the numbers start again:
 * a coil then gets the SessionCoil it had by what it is connected through (port, address, simulator options), and if
 * that changed by its UD3 ID, if exactly one earlier coil had it.
 *
 * What is saved for a later start of Teslaterm goes by the UD3's ID instead (main/SavedCoilData.ts).
 */
export interface SessionCoil {
    // Number of the connection, unique while Teslaterm runs (CoilIDs are given out again)
    readonly id: number;
    target: string;
    // What the UD3 reported; the ID also if it isn't unique (simulators)
    name?: string;
    reportedUID?: string;
    // Reported since the coils were opened
    identified: boolean;
    settings?: CoilSettings;
    cache?: CachedCoil;
    // Hash of the VMS presets last sent; null: not known
    sentVMS?: string | null;
    // Mixer settings by song key; null: the song has none for this coil
    readonly songs: Map<string, CoilMixerState | null>;
    // Volume fader (percent), kept while the coils are closed
    volumePercent?: number;
}

// All UD3 simulators report this ID (UD3/simulator/sim_hw.c): it says nothing about which one it is
const SIMULATOR_UID = '0001e2400006f855';

const known: SessionCoil[] = [];
const open = new Map<CoilID, SessionCoil>();
let nextID = 1;

export function isUniqueUID(uid: string | undefined) {
    return uid !== undefined && uid !== SIMULATOR_UID;
}

function targetKey(target: ConnectionTarget): string {
    const text = (v: string | undefined) => (v || '').trim().toLowerCase();
    if (isSimulatorType(target.type)) {
        return 'sim:' + JSON.stringify(Object.entries(target.simOptions).sort(([a], [b]) => a < b ? -1 : 1));
    } else if (target.type === UD3ConnectionType.udp_min) {
        const udp = target.udpOptions;
        return `udp:${udp.useDesc ? 'name ' + text(udp.remoteDesc) : text(udp.remoteIP)}:${udp.udpMinPort}`;
    }
    const serial = target.serialOptions;
    return serial.autoconnect ? `usb:${text(serial.autoVendorID)}:${text(serial.autoProductID)}` :
        `serial:${text(serial.serialPort)}`;
}

function makeSessionCoil(target: string): SessionCoil {
    const coil: SessionCoil = {id: nextID++, identified: false, songs: new Map(), target};
    known.push(coil);
    return coil;
}

const isOpen = (coil: SessionCoil) => [...open.values()].includes(coil);

/** A coil is opened from the connect screen */
export function openSessionCoil(coil: CoilID, target: ConnectionTarget) {
    const key = targetKey(target);
    const session = known.find((c) => c.target === key && !isOpen(c)) ?? makeSessionCoil(key);
    session.identified = false;
    open.set(coil, session);
}

export function closeSessionCoils() {
    open.clear();
}

/**
 * The UD3 told its name and ID.
 * @return true if the coil turned out to be another one of this session (or a new one) than its connection said
 */
export function identifySessionCoil(coil: CoilID, name: string, uid: string | undefined): boolean {
    const current = open.get(coil);
    if (!current) {
        // The firmware updater's
        return false;
    }
    let session = current;
    if (uid && current.reportedUID !== uid) {
        const same = known.filter((c) => c.reportedUID === uid);
        const other = same.length === 1 ? same[0] : undefined;
        const holder = [...open].find(([, c]) => c === other)?.[0];
        if (other && holder === undefined) {
            session = other;
        } else if (other && current.reportedUID && !other.identified) {
            // Two coils changed places (e.g. their serial ports)
            session = other;
            open.set(holder, current);
        } else if (current.reportedUID) {
            session = makeSessionCoil(current.target);
        }
        if (session !== current) {
            // The connection now leads to this coil
            const target = current.target;
            current.target = session.target;
            session.target = target;
            open.set(coil, session);
        }
    }
    session.name = name;
    session.reportedUID = uid;
    session.identified = true;
    return session !== current;
}

export function getSessionCoil(coil: CoilID): SessionCoil | undefined {
    return open.get(coil);
}

/** The coil as saved data knows it; also while its connection is lost. Undefined until it told its name */
export function getCoilIdentity(coil: CoilID): CoilIdentity | undefined {
    const session = open.get(coil);
    return session?.name ? {
        name: session.name, uid: isUniqueUID(session.reportedUID) ? session.reportedUID : undefined,
    } : undefined;
}

/** For settings of a song that were replaced as a whole (a show bundle was opened) */
export function forgetSessionSong(song: string) {
    known.forEach((coil) => coil.songs.delete(song));
}

/** "Save as": the song goes on under another key */
export function copySessionSong(from: string, to: string) {
    for (const coil of from !== to ? known : []) {
        if (coil.songs.has(from)) {
            coil.songs.set(to, structuredClone(coil.songs.get(from)));
        }
    }
}
