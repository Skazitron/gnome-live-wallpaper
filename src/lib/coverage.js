// Tells on which screens windows cover the wallpaper, so it can pause there.
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SETTLE_MS = 300;

function isCovered(monitor, windows) {
    const uncovered = Mtk.Region.create_rectangle(Main.layoutManager.getWorkAreaForMonitor(monitor.index));
    windows.forEach(window => uncovered.subtract_rectangle(window.get_frame_rect()));
    return uncovered.is_empty();
}

export class Coverage {
    constructor(onChanged) {
        this.covered = []; // Numbers of the monitors
        this._onChanged = onChanged;
        const check = () => this._check();
        const checkSoon = () => this._checkSoon();
        global.display.connectObject(
            'restacked', checkSoon,
            'grab-op-end', checkSoon,
            'workareas-changed', checkSoon,
            'in-fullscreen-changed', checkSoon,
            'window-entered-monitor', checkSoon, this);
        global.window_manager.connectObject(
            'map', checkSoon,
            'destroy', checkSoon,
            'minimize', checkSoon,
            'unminimize', checkSoon,
            'size-changed', checkSoon,
            'switch-workspace', checkSoon, this);
        // The overview shows the wallpaper, whatever the windows do.
        Main.overview.connectObject('showing', check, 'hidden', checkSoon, this);
        this._checkSoon();
    }

    destroy() {
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
    }

    /** Waits for animations to end, and turns a burst of signals into one check. */
    _checkSoon() {
        this._timeoutId ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._timeoutId = 0;
            this._check();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Whether none of it can be seen. */
    get complete() {
        return this.covered.length === Main.layoutManager.monitors.length;
    }

    _check() {
        const windows = global.workspace_manager.get_active_workspace().list_windows().filter(w =>
            !w.minimized && w.window_type !== Meta.WindowType.DESKTOP);
        const covered = Main.overview.visible ? [] : Main.layoutManager.monitors
            .filter(monitor => isCovered(monitor, windows)).map(monitor => monitor.index);
        if (covered.join() === this.covered.join())
            return;
        this.covered = covered;
        this._onChanged();
    }
}
