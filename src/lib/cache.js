// Files made from the wallpapers, in ~/.cache/live-wallpaper. Every name starts with the version
// of the wallpaper it was made from, so nothing made from an older one is ever used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const FORMAT = 1; // Raise this when the files themselves should be made differently.
export const FOLDER = GLib.build_filenamev([GLib.get_user_cache_dir(), 'live-wallpaper']);

const hash = text => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, text, -1).slice(0, 16);
export const exists = path => GLib.file_test(path, GLib.FileTest.EXISTS);

/** Differs for every file, and after every change to it. Null if the file is gone. */
export function versionOf(path) {
    try {
        const info = Gio.File.new_for_path(path)
            .query_info('standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        return hash([FORMAT, path, info.get_size(), info.get_attribute_uint64('time::modified')].join('\n'));
    } catch {
        return null;
    }
}

/** The paths of all files in the cache. */
export function list() {
    const paths = [];
    try {
        const files = Gio.File.new_for_path(FOLDER)
            .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = files.next_file(null));)
            paths.push(GLib.build_filenamev([FOLDER, info.get_name()]));
        files.close(null);
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            throw e;
    }
    return paths;
}

/** Removes what was made from anything but these wallpapers. */
export function removeOthers(wallpapers) {
    const versions = new Set(wallpapers.map(versionOf));
    for (const path of list()) {
        // Only files this extension made.
        const [, version] = GLib.path_get_basename(path).match(/^([0-9a-f]{16})-\d+/) ?? [];
        if (version && !versions.has(version))
            GLib.unlink(path);
    }
}
