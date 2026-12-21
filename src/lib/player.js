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
 *  'covered' (monitorIndex, windowActor): this one stays open, but a newer one has faded in over it
 *  'settled' (path, monitorIndexes): it has faded in there
 *  'failed' (path, message): this file can't be played
 *  'fatal' (message): no file can be played
 *  'crashed' (path, seconds): after running for that long
 */
export class Player extends Signals.EventEmitter {
    constructor(extensionPath) {
        super();
        this._extensionPath = extensionPath;
        this._state = null;
        // Oldest first. On each monitor, the newest one counts. The others are still visible
        // below it while it loads and fades in.
        this._renderers = [];
        this._isInterrupted = false;
        global.display.connectObject('restacked', () => this._keepAtBottom(), this);
        // GStreamer 1.28 crashes when a monitor it knows goes away, so it has to stop before that.
        global.backend.get_monitor_manager().connectObject('monitors-changing', () => {
            this._isInterrupted = true;
            this._stopAll();
        }, this);
    }

    /** See open() in media.js for what's in a state. */
    update(state) {
        this._state = state;
        this._renderers.forEach(renderer => renderer.update(state));
    }

    /** Has to be called when the monitors have changed. Until then, show() does nothing. */
    resume() {
        this._isInterrupted = false;
    }

    /**
     * Takes a list of {path, monitors}. The monitors in one entry share a renderer, so that a video
     * is decoded only once. Monitors that show the right thing already aren't disturbed.
     */
    show(groups, fadeMs) {
        if (this._isInterrupted)
            return;
        for (const {path, monitors} of groups) {
            const renderer = this._newestOn(monitors[0].index);
            if (!monitors.every(m => this._newestOn(m.index) === renderer && renderer?.shows(path, m)))
                this._start(path, monitors, fadeMs);
        }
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
        this._renderers.forEach(renderer => this._drop(renderer));
    }

    _newestOn(monitorIndex) {
        return this._renderers.findLast(renderer => renderer.monitors.has(monitorIndex));
    }

    _start(path, monitors, fadeMs) {
        for (const loading of this._renderers.filter(r => !r.isReady))
            monitors.forEach(({index}) => this._leave(loading, index));

        const renderer = new RendererProcess(this._extensionPath, path, monitors, this._state);
        this._renderers.push(renderer);
        renderer.connect('ready', () => this._reveal(renderer, fadeMs));
        renderer.connect('window', (_renderer, index, actor) => {
            if (!renderer.monitors.has(index))
                return; // It took too long, and stays invisible.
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
                this.emit('crashed', path, renderer.age);
        });
    }

    _reveal(renderer, fadeMs) {
        for (const index of renderer.monitors.keys()) {
            this._renderers.filter(r => r.isReady && r.monitors.has(index)).slice(0, -MAX_LEAVING)
                .forEach(leaving => this._leave(leaving, index));
        }
        renderer.isReady = true;
        renderer.settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fadeMs + FADE_MARGIN_MS, () => {
            renderer.settleId = 0;
            this._settle(renderer);
            return GLib.SOURCE_REMOVE;
        });
    }

    _settle(renderer) {
        const older = this._renderers.slice(0, this._renderers.indexOf(renderer));
        const indexes = [...renderer.monitors.keys()];
        for (const index of indexes)
            older.forEach(leaving => this._leave(leaving, index));
        const newest = indexes.filter(index => this._newestOn(index) === renderer);
        if (newest.length)
            this.emit('settled', renderer.path, newest);
    }

    /** One renderer isn't needed on a monitor anymore. If it's on another one too, it keeps running. */
    _leave(renderer, monitorIndex) {
        if (!renderer.monitors.has(monitorIndex))
            return;
        renderer.leave(monitorIndex);
        const actor = renderer.windowOn(monitorIndex)?.get_compositor_private();
        if (!renderer.monitors.size)
            this._drop(renderer);
        else if (actor)
            this.emit('covered', monitorIndex, actor);
    }

    /** Returns whether it was still needed. */
    _drop(renderer) {
        const needed = [...renderer.monitors.keys()].some(index => this._newestOn(index) === renderer);
        if (renderer.settleId)
            GLib.source_remove(renderer.settleId);
        renderer.settleId = 0;
        renderer.stop();
        this._renderers = this._renderers.filter(r => r !== renderer);
        return needed;
    }

    /**
     * Below everything else, and newer ones on top of those they replace. The desktop
     * icons extension lowers its own windows, so this has to be repeated.
     */
    _keepAtBottom() {
        // Not global.get_window_actors(), because that extension hides its windows from it.
        const stack = global.compositor.get_window_actors().map(actor => actor.meta_window);
        const ours = this._renderers.flatMap(renderer => [...renderer.windows]).filter(window => stack.includes(window));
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
