// Makes copies of videos that are cheaper to play. See prepare.sh.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {exists, FOLDER, versionOf} from './cache.js';

const NO_USE = '.original'; // An empty file that says a copy wouldn't help
const SIGTERM = 15;

export class Copies {
    /** Calls onReady() whenever there's a new copy. */
    constructor(extensionPath, onReady) {
        this._script = `${extensionPath}/lib/prepare.sh`;
        this._onReady = onReady;
        this._available = ['ffmpeg', 'ffprobe', 'nice'].every(program => GLib.find_program_in_path(program));
        this._queue = [];
        this._target = null;
        this._process = null;
    }

    destroy() {
        this._queue = [];
        this._onReady = null;
        this._process?.send_signal(SIGTERM);
        this._process = null;
    }

    /** What copies should be made for: the size to fill in pixels, and the frame rate or 0. */
    setTarget(width, height, fps) {
        this._target = [width, height, fps];
    }

    /** The file to play for this video: the copy, if there is one. */
    find(path) {
        const copy = this._copyOf(path);
        return copy && exists(copy) ? copy : path;
    }

    /** Never uses a copy of this video again, because it doesn't work. */
    reject(path) {
        const copy = this._copyOf(path);
        GLib.unlink(copy);
        GLib.file_set_contents(copy + NO_USE, '');
    }

    /** Makes the copies that are still missing, one at a time. */
    prepare(paths) {
        if (!this._available || !this._target)
            return;
        this._queue = paths.filter(path => {
            const copy = this._copyOf(path);
            return copy && !exists(copy) && !exists(copy + NO_USE);
        });
        this._next();
    }

    /** Null for pictures, and for files that are gone. */
    _copyOf(path) {
        const [type] = Gio.content_type_guess(path, null);
        if (!this._target || (type.startsWith('image/') && type !== 'image/gif'))
            return null;
        const version = versionOf(path);
        return version && GLib.build_filenamev([FOLDER, `${version}-${this._target.join('-')}.mp4`]);
    }

    _next() {
        if (this._process || !this._queue.length)
            return;
        const path = this._queue.shift();
        const copy = this._copyOf(path);
        if (!copy) {
            this._next();
            return;
        }
        GLib.mkdir_with_parents(FOLDER, 0o700);
        this._process = Gio.Subprocess.new(
            ['nice', '-n', '19', 'sh', this._script, path, copy, ...this._target.map(String)],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._process.wait_async(null, process => {
            if (process !== this._process)
                return; // Destroyed in the meantime.
            this._process = null;
            if (exists(copy))
                this._onReady();
            else
                GLib.file_set_contents(copy + NO_USE, '');
            this._next();
        });
    }
}
