// Shows one wallpaper after another, each from its own process. See rendererProcess.js.
import GLib from 'gi://GLib';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RendererProcess} from './rendererProcess.js';

const FADE_MARGIN_MS = 700; // It takes a moment for the windows to find their place.
const MAX_LEAVING = 2; // When skipping through wallpapers faster than they fade.

/**
 * Signals:
 *  'window' (monitorIndex, windowActor, fadeMs): show this from now on
 *  'settled' (path): it has faded in
 *  'failed' (path, message): this file can't be played
 *  'fatal' (message): no file can be played
 *  'crashed' (path)
 */
export class Player extends Signals.EventEmitter {
    constructor(extensionPath) {
        super();
        this._extensionPath = extensionPath;
        this._state = null;
        this._monitors = [];
        this._loading = null;
        this._current = null;
        this._leaving = []; // Still visible below the current one while that fades in.
        this._interrupted = null;
        global.display.connectObject('restacked', () => this._keepAtBottom(), this);
        // GStreamer 1.28 crashes when a monitor it knows goes away, so it has to stop before that.
        global.backend.get_monitor_manager().connectObject('monitors-changing', () => {
            this._interrupted ??= (this._loading ?? this._current)?.path ?? null;
            this._stopAll();
        }, this);
    }

    /** See open() in media.js for what's in a state. */
    update(state) {
        this._state = state;
        this._loading?.update(state);
        this._current?.update(state);
    }

    /** Windows are made for a certain monitor, so when those change, the wallpaper opens again. */
    setMonitors(monitors) {
        const changed = JSON.stringify(monitors) !== JSON.stringify(this._monitors);
        this._monitors = monitors;
        const path = this._interrupted ?? (this._loading ?? this._current)?.path;
        if (path && (changed || this._interrupted))
            this.show(path, 0);
    }

    show(path, fadeMs) {
        this._interrupted = null;
        this._loading?.stop();
        const renderer = new RendererProcess(this._extensionPath, path, this._monitors, this._state);
        this._loading = renderer;
        renderer.connect('ready', () => this._reveal(renderer, fadeMs));
        renderer.connect('window', (_renderer, index, actor) => {
            this._keepAtBottom();
            this.emit('window', index, actor, fadeMs);
        });
        renderer.connect('failed', (_renderer, message) => {
            this._drop(renderer);
            this.emit('failed', path, message);
        });
        renderer.connect('fatal', (_renderer, message) => this.emit('fatal', message));
        renderer.connect('exited', () => {
            if (this._drop(renderer))
                this.emit('crashed', path);
        });
    }

    /** Stops after a delay, if there's a fade-out to wait for. */
    stop(delayMs = 0) {
        global.display.disconnectObject(this);
        if (delayMs) {
            // Nothing needs to cancel this: if the shell goes away, so do the processes.
            GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, delayMs, () => this.stop());
        } else {
            global.backend.get_monitor_manager().disconnectObject(this);
            this._stopAll();
        }
    }

    _stopAll() {
        if (this._fadeId)
            GLib.source_remove(this._fadeId);
        this._fadeId = 0;
        this._all.forEach(renderer => renderer.stop());
        [this._loading, this._current, this._leaving] = [null, null, []];
    }

    /** Oldest first. */
    get _all() {
        return [...this._leaving, this._current, this._loading].filter(Boolean);
    }

    _reveal(renderer, fadeMs) {
        this._loading = null;
        if (this._current)
            this._leaving.push(this._current);
        while (this._leaving.length > MAX_LEAVING)
            this._leaving.shift().stop();
        this._current = renderer;

        if (this._fadeId)
            GLib.source_remove(this._fadeId);
        this._fadeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fadeMs + FADE_MARGIN_MS, () => {
            this._fadeId = 0;
            this._leaving.splice(0).forEach(leaving => leaving.stop());
            this.emit('settled', renderer.path);
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Returns whether it was still needed. */
    _drop(renderer) {
        renderer.stop();
        const needed = renderer === this._loading || renderer === this._current;
        if (renderer === this._loading)
            this._loading = null;
        if (renderer === this._current)
            this._current = null;
        this._leaving = this._leaving.filter(r => r !== renderer);
        return needed;
    }

    /**
     * Below everything else, and the newest one on top of the one it replaces. The desktop
     * icons extension lowers its own windows, so this has to be repeated.
     */
    _keepAtBottom() {
        // Not global.get_window_actors(), because that extension hides its windows from it.
        const stack = global.compositor.get_window_actors().map(actor => actor.meta_window);
        const ours = this._all.flatMap(renderer => [...renderer.windows]).filter(window => stack.includes(window));
        if (ours.every((window, i) => window === stack[i]))
            return;
        for (const window of ours.reverse()) {
            window.lower();
            // That only shows a frame later. Until then, the wallpaper would cover the desktop
            // icons, and they'd flicker with every click on the desktop.
            global.window_group.set_child_above_sibling(window.get_compositor_private(),
                Main.layoutManager._backgroundGroup);
        }
    }
}
