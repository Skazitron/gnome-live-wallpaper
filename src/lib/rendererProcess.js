// Starts the program that draws the wallpaper and talks to it. See src/renderer/main.js.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

const MESA_EGL = '/usr/share/glvnd/egl_vendor.d/50_mesa.json';
const MESA_GPU_VENDORS = ['0x8086', '0x1002']; // Intel and AMD

/** On laptops with a second, NVIDIA GPU, keeps the renderer from waking it up. */
function integratedGpuEnvironment() {
    const hasMesaGpu = () => [128, 129, 130, 131].some(n => {
        try {
            const [, vendor] = GLib.file_get_contents(`/sys/class/drm/renderD${n}/device/vendor`);
            return MESA_GPU_VENDORS.includes(new TextDecoder().decode(vendor).trim());
        } catch {
            return false;
        }
    });
    if (!GLib.file_test(MESA_EGL, GLib.FileTest.EXISTS) || !hasMesaGpu())
        return {};
    return {__EGL_VENDOR_LIBRARY_FILENAMES: MESA_EGL, VK_LOADER_DRIVERS_DISABLE: '*nvidia*'};
}

const PLACE_TIMEOUT_MS = 500;

/** The renderer names its windows live-wallpaper-<monitor>. */
const monitorIndex = window => Number(window.wm_class?.split('-').at(-1));

/** Null if the monitor is gone. */
function monitorRect(window) {
    const index = monitorIndex(window);
    return index < global.display.get_n_monitors() ? global.display.get_monitor_geometry(index) : null;
}

/** Clicks go to whatever is behind: the desktop icons or the desktop menu. */
function ignoreClicks(actor) {
    actor.reactive = false;
    actor.get_children().forEach(ignoreClicks);
}

/**
 * Signals:
 *  'ready': all windows are open, and can fade in
 *  'window' (monitorIndex, windowActor): follows 'ready', once for each window, when it's in its place
 *  'failed' (message): this file can't be played
 *  'fatal' (message): no file can be played
 *  'exited': it stopped without being asked to
 */
export class RendererProcess extends Signals.EventEmitter {
    /** See main.js for `monitors` and `state`. */
    constructor(extensionPath, path, monitors, state) {
        super();
        this.path = path;
        this.windows = new Set();
        this.monitors = new Map(monitors.map(m => [m.index, m])); // Those that still need it
        this.isReady = false;
        this.startedAt = GLib.get_monotonic_time();
        this._indexes = monitors.map(m => m.index);
        this._state = state;
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });
        for (const [name, value] of Object.entries(integratedGpuEnvironment()))
            launcher.setenv(name, value, true);
        this._process = launcher.spawnv(['gjs', '-m', `${extensionPath}/renderer/main.js`,
            JSON.stringify({path, monitors, state: this._stateHere})]);
        this._pid = Number(this._process.get_identifier());
        this._stdin = this._process.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({base_stream: this._process.get_stdout_pipe()});
        this._cancellable = new Gio.Cancellable();
        this._readEvents();
        this._process.wait_async(this._cancellable, (_process, result) => {
            try {
                this._process.wait_finish(result);
            } catch {
                return; // We stopped it.
            }
            this._disconnect();
            this.emit('exited');
        });

        global.display.connectObject(
            'window-created', (_display, window) => this._adopt(window),
            'workareas-changed', () => this.windows.forEach(window => this._place(window)), this);
        global.window_manager.connectObject(
            'map', (_wm, actor) => this._onMap(actor), this);
    }

    update(state) {
        this._state = state;
        this._send('update', this._stateHere);
    }

    /** In seconds. */
    get age() {
        return (GLib.get_monotonic_time() - this.startedAt) / 1e6;
    }

    shows(path, monitor) {
        return path === this.path && JSON.stringify(monitor) === JSON.stringify(this.monitors.get(monitor.index));
    }

    windowOn(index) {
        return [...this.windows].find(window => monitorIndex(window) === index);
    }

    /** From now on, something else covers it on this monitor. */
    leave(index) {
        this.monitors.delete(index);
        this.update(this._state);
    }

    /** It can pause while no monitor shows it, even if there's another wallpaper that can be seen. */
    get _stateHere() {
        const visible = [...this.monitors.keys()].filter(index => !this._state.frozen.includes(index));
        return {
            ...this._state,
            paused: this._state.paused || !visible.length,
            frozen: this._indexes.filter(index => !visible.includes(index)),
        };
    }

    /** Its windows close right away. */
    stop() {
        this._disconnect();
        this._process.force_exit();
    }

    _send(command, args) {
        try {
            this._stdin.write_all(`${JSON.stringify({command, ...args})}\n`, null);
        } catch (e) {
            // It just crashed. The 'exited' signal follows.
            console.warn(`Live Wallpaper: couldn't send "${command}": ${e.message}`);
        }
    }

    _disconnect() {
        this._cancellable.cancel();
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        this.windows.clear();
    }

    _readEvents() {
        this._stdout.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (_stream, result) => {
            let line;
            try {
                [line] = this._stdout.read_line_finish_utf8(result);
            } catch {
                return; // Stopped.
            }
            if (line === null)
                return;
            if (line.startsWith('{'))
                this._onEvent(JSON.parse(line));
            else
                console.warn(`Live Wallpaper: ${line}`); // The last words of GLib when it aborts
            if (!this._cancellable.is_cancelled())
                this._readEvents();
        });
    }

    _onEvent({event, message}) {
        this.emit(event, message);
        if (event === 'ready') {
            for (const window of this.windows) {
                this._whenPlaced(window, () =>
                    this.emit('window', monitorIndex(window), window.get_compositor_private()));
            }
        }
    }

    /** Makes a new window part of the desktop, before it first appears. */
    _adopt(window) {
        if (window.get_pid() !== this._pid)
            return;
        this.windows.add(window);
        window.connectObject('unmanaging', () => this.windows.delete(window), this);
        window.set_type(Meta.WindowType.DESKTOP);
        window.hide_from_window_list();
    }

    _onMap(actor) {
        const window = actor.meta_window;
        if (!this.windows.has(window))
            return;
        actor.opacity = 0; // Backdrop fades it in.
        ignoreClicks(actor);
        // To save work, the shell can send a window that fills the screen straight to the display
        // and draw nothing else. With this one, the panel, the dock and the icons would be gone.
        // It only does that with windows that have nothing but their own content.
        actor.add_child(new Clutter.Actor());
        this._place(window);
        this._send('opened', {index: monitorIndex(window)});
    }

    /** The renderer has to agree to a move first. Until then, the window may be on the wrong monitor. */
    _whenPlaced(window, callback) {
        const finish = () => {
            GLib.source_remove(timeout);
            signals.forEach(id => window.disconnect(id));
            if (this.windows.has(window))
                callback();
        };
        const check = () => {
            const rect = monitorRect(window);
            if (rect && window.get_frame_rect().equal(rect))
                finish();
        };
        const timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PLACE_TIMEOUT_MS, () => {
            finish(); // Better a bit off than not at all.
            return GLib.SOURCE_REMOVE;
        });
        const signals = [
            window.connect('position-changed', check),
            window.connect('size-changed', check),
            window.connect('unmanaging', () => {
                this.windows.delete(window);
                finish();
            }),
        ];
        check();
    }

    /**
     * A window must be exactly where its monitor is. The shell only repaints parts that
     * changed, and works out which parts of the copies to repaint from the window's place.
     */
    _place(window) {
        const rect = monitorRect(window);
        if (rect)
            window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
        else
            window.get_compositor_private()?.hide(); // Its monitor was unplugged.
    }
}
