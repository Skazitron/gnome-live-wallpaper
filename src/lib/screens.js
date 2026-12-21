// Which wallpaper goes on which screen. All screens follow the timer together, unless the setting
// `screens` holds another choice for them. Used by the shell, the settings window and the tests.
import GLib from 'gi://GLib';

import {pickNext} from './playlist.js';

export const Mode = {
    FOLLOW: 'follow', // The normal case, so it isn't in the setting
    OWN: 'own', // Changes at the same time as the others, but to another wallpaper
    FIXED: 'fixed', // Always the same wallpaper
};

/** Tells screens apart by what they are, so a choice stays with a screen that moves to another port. */
export function screenIds(monitors) {
    const ids = monitors.map(({vendor, product, serial}) => [vendor, product, serial].join(' '));
    // Two of the same kind don't always have a serial number.
    return ids.map((id, i) => ids.indexOf(id) === ids.lastIndexOf(id) ? id : `${id} ${monitors[i].connector}`);
}

/** A Map of screen ids to {mode, name}, without the screens that follow the timer. */
export function readChoices(settings) {
    return new Map(Object.entries(settings.get_value('screens').deepUnpack())
        .map(([id, [mode, name]]) => [id, {mode, name}]));
}

export function writeChoices(settings, choices) {
    settings.set_value('screens', new GLib.Variant('a{s(ss)}',
        Object.fromEntries([...choices].map(([id, {mode, name}]) => [id, [mode, name]]))));
}

/** Whether a screen follows the timer. Also if what it should always show is missing or broken. */
export function follows(id, choices, playable) {
    const choice = choices.get(id);
    return !choice || (choice.mode === Mode.FIXED && !playable.includes(choice.name));
}

export function nameOn(id, {current, choices}, playable) {
    return follows(id, choices, playable) ? current : choices.get(id).name;
}

/** The wallpapers that take turns. What's always on one screen doesn't come up on the others. */
export function rotation(choices, playable) {
    const fixed = [...choices.values()].filter(c => c.mode === Mode.FIXED).map(c => c.name);
    return playable.filter(name => !fixed.includes(name));
}

/**
 * Picks another wallpaper wherever isDue(name, id) says so. The id is empty for the wallpaper of all
 * screens that follow the timer. Takes and returns {current, choices}. `screens` are the ids of the
 * connected ones, `names` all files, `playable` those that work, and seenOn(id) gives the Set for pickNext().
 */
export function advance({current, choices}, {screens, names, playable, shuffle, seenOn}, isDue) {
    const turns = rotation(choices, playable);
    const skip = names.filter(name => !turns.includes(name));
    const next = (id, name, elsewhere) => {
        const other = pickNext(names, name, shuffle, seenOn(id), [...skip, ...elsewhere]);
        if (other)
            return other;
        const canStay = playable.includes(name);
        if (canStay && !elsewhere.includes(name))
            return name;
        return pickNext(names, name, shuffle, seenOn(id), skip) ?? (canStay ? name : playable[0]);
    };

    if (screens.some(id => follows(id, choices, playable)) && isDue(current, ''))
        current = next('', current, []);
    choices = new Map(choices);
    for (const id of screens) {
        const {mode, name} = choices.get(id) ?? {};
        if (mode !== Mode.OWN || !isDue(name, id))
            continue;
        const elsewhere = screens.filter(other => other !== id)
            .map(other => nameOn(other, {current, choices}, playable));
        choices.set(id, {mode, name: next(id, name, elsewhere)});
    }
    return {current, choices};
}
