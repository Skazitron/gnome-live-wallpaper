// Which wallpapers there are and which comes next. Used by the shell, the settings window and the tests.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export function wallpaperFolder(settings) {
    const videos = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS) ??
        GLib.build_filenamev([GLib.get_home_dir(), 'Videos']);
    return settings.get_string('folder') || GLib.build_filenamev([videos, 'Live Wallpapers']);
}

/** File names of the videos and pictures in a folder, sorted the way the Files app does. */
export function listWallpapers(folder) {
    const names = [];
    try {
        const children = Gio.File.new_for_path(folder).enumerate_children(
            'standard::name,standard::type,standard::is-hidden,standard::fast-content-type',
            Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = children.next_file(null));) {
            const type = info.get_attribute_string('standard::fast-content-type') ?? '';
            if (info.get_file_type() === Gio.FileType.REGULAR && !info.get_is_hidden() &&
                /^(video|image)\//.test(type))
                names.push(info.get_name());
        }
        children.close(null);
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) &&
            !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_DIRECTORY))
            throw e;
    }
    return names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
}

/** Calls back when files come or go. Returns null if the system has no file watchers left. */
export function watchFolder(folder, onChanged) {
    try {
        const monitor = Gio.File.new_for_path(folder).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        monitor.connect('changed', (_monitor, _file, _other, event) => onChanged(event));
        return monitor;
    } catch (e) {
        console.warn(`Live Wallpaper: can't watch ${folder} for changes: ${e.message}`);
        return null;
    }
}

/**
 * The wallpaper after `current`, or null if there is no other one.
 * When shuffling, `seen` (a Set this function updates) makes every wallpaper
 * come up once before any repeats. Those in `skip` are never picked.
 */
export function pickNext(names, current, shuffle, seen, skip = [], random = Math.random) {
    const others = names.filter(n => n !== current && !skip.includes(n));
    if (!others.length)
        return null;
    if (!shuffle)
        return others.find(n => names.indexOf(n) > names.indexOf(current)) ?? others[0];

    seen.add(current);
    let unseen = others.filter(n => !seen.has(n));
    if (!unseen.length) {
        seen.clear();
        unseen = others;
    }
    return unseen[Math.floor(random() * unseen.length)];
}

/** Seconds until the next change is due. Zero or less means now. */
export function secondsUntilDue(lastChange, intervalMinutes, now) {
    // A clock that was set back would otherwise hold up the timer.
    const elapsed = Math.max(0, now - lastChange);
    return lastChange > now ? intervalMinutes * 60 : intervalMinutes * 60 - elapsed;
}
