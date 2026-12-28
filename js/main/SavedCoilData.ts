import {SavedForCoil} from "../common/UIConfig";

/*
 * Data saved per coil (tt-ui-config.json, show bundles): maps from the coil's name to its data, as Teslaterm always
 * wrote them, so older versions find what they look for. Since names aren't unique, each entry also holds the ID of
 * the UD3 it belongs to, and only that decides: a second coil with the same name has its entry under "name [ID]",
 * which an older version keeps but doesn't use.
 *
 * An entry without an ID is from an older version (which also drops the ID of an entry it changes) or from a coil that
 * has no unique ID (simulators). It is adopted by the first coil with that name and an ID (UIConfigHandler).
 */
export interface CoilIdentity {
    name: string;
    // Only if it is unique
    uid?: string;
}

export type ByCoil<T> = {[key: string]: T & SavedForCoil};

const withID = (coil: CoilIdentity) => `${coil.name} [${coil.uid ?? 'no ID'}]`;

/** The key of the coil's entry */
export function savedKey<T>(map: ByCoil<T> | undefined, coil: CoilIdentity): string | undefined {
    if (!map) {
        return undefined;
    } else if (coil.uid) {
        return Object.keys(map).find((key) => map[key]?.uid === coil.uid);
    }
    return [coil.name, withID(coil)].find((key) => map[key] && !map[key].uid);
}

/** The coil's data without what identifies it */
export function readSaved<T extends object>(map: ByCoil<T> | undefined, coil: CoilIdentity): T | undefined {
    const key = savedKey(map, coil);
    if (key === undefined) {
        return undefined;
    }
    const {uid, coilName, ...data} = map[key];
    return data as unknown as T;
}

/** adopt: may take over an entry without an ID */
export function writeSaved<T extends object>(
    map: ByCoil<T> | undefined, coil: CoilIdentity, data: T, adopt: boolean,
): {map: ByCoil<T>, key: string} {
    const byName = map?.[coil.name];
    const free = !byName || (!byName.uid && (adopt || !coil.uid));
    const key = savedKey(map, coil) ?? (free ? coil.name : withID(coil));
    const entry = coil.uid ? {...data, coilName: coil.name, uid: coil.uid} : data;
    return {key, map: {...map, [key]: entry as T & SavedForCoil}};
}

/** The coil takes over an entry with its name and no ID, unless it has one. In place; true if it did */
export function adoptSaved<T extends object>(map: ByCoil<T> | undefined, coil: CoilIdentity): boolean {
    const byName = map?.[coil.name];
    if (!byName || byName.uid || !coil.uid || savedKey(map, coil) !== undefined) {
        return false;
    }
    map[coil.name] = {...byName, coilName: coil.name, uid: coil.uid};
    return true;
}

/** The entry of a coil with an ID goes under its current name (in place); returns the keys if it moved */
export function moveToName<T extends object>(
    map: ByCoil<T> | undefined, coil: CoilIdentity,
): {from: string, to: string} | undefined {
    const from = coil.uid ? savedKey(map, coil) : undefined;
    if (from === undefined || from === coil.name) {
        return undefined;
    }
    const to = map[coil.name] ? withID(coil) : coil.name;
    if (to === from) {
        return undefined;
    }
    map[to] = {...map[from], coilName: coil.name};
    delete map[from];
    return {from, to};
}
