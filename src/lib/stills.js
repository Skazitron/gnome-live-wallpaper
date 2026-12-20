// A picture of each wallpaper, exactly as it looks on each size of monitor. Backdrop puts it in
// place of the normal wallpaper, which would otherwise show whenever no video is open: while
// logging in and out, after unlocking, and when a monitor is plugged in.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {exists, FOLDER, list, versionOf} from './cache.js';

Gio._promisify(Shell.Screenshot, 'composite_to_stream');

function pathFor(wallpaper, {pixelWidth, pixelHeight}) {
    const version = versionOf(wallpaper);
    return version && GLib.build_filenamev([FOLDER, `${version}-${pixelWidth}x${pixelHeight}.png`]);
}

/** A picture for this monitor, or else for another one. Null if there's none yet. */
export function findStill(wallpaper, monitor) {
    const path = pathFor(wallpaper, monitor);
    if (!path || exists(path))
        return path;
    const prefix = path.slice(0, path.lastIndexOf('-') + 1);
    return list().find(other => other.startsWith(prefix) && other.endsWith('.png')) ?? null;
}

/** Takes a picture of the window that shows this wallpaper, unless there is one already. */
export async function saveStill(wallpaper, monitor, windowActor) {
    const path = pathFor(wallpaper, monitor);
    if (!path || exists(path))
        return;
    const texture = windowActor.paint_to_content(null).get_texture();
    GLib.mkdir_with_parents(FOLDER, 0o700);
    const file = Gio.File.new_for_path(`${path}.part`);
    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await Shell.Screenshot.composite_to_stream(texture, 0, 0, texture.get_width(), texture.get_height(),
        1, null, 0, 0, 1, stream);
    stream.close(null);
    file.move(Gio.File.new_for_path(path), Gio.FileCopyFlags.OVERWRITE, null, null);
}
