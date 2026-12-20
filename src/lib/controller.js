// Decides what plays and when. The settings are the source of truth: changing
// `current`, here or in the settings window, is what switches the wallpaper.
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {FADE_MS} from './backdrop.js';
import {Battery} from './battery.js';
import {removeOthers} from './cache.js';
import {Copies} from './copies.js';
import {Coverage} from './coverage.js';
import {listWallpapers, pickNext, secondsUntilDue, wallpaperFolder, watchFolder} from './playlist.js';
import {Player} from './player.js';
import {findStill, saveStill} from './stills.js';

const FOLDER_SETTLE_MS = 1000;
const QUICK_CRASH_SECONDS = 10;
const RESTART_SECONDS = 1;
const NORMAL_FPS = 30;
const BATTERY_FPS = 15;
const now = () => Math.floor(Date.now() / 1000);

/** Emits 'changed' when `status` may be different. */
export class Controller extends Signals.EventEmitter {
    constructor(settings, extensionPath, backdrop) {
        super();
        this._settings = settings;
        this._extensionPath = extensionPath;
        this._seen = new Set();
        this._broken = new Set();
        this._error = null;

        this._backdrop = backdrop;
        this._copies = new Copies(extensionPath, () => this._sync());
        this._coverage = new Coverage(() => this._sync());
        this._battery = new Battery(() => this._sync());
        settings.connectObject(
            'changed::active', () => {
                this._broken.clear();
                this._error = null;
                this._sync();
            },
            'changed::folder', () => this._watchFolder(),
            'changed::current', () => this._onCurrentChanged(),
            'changed::interval', () => this._restartTimer(),
            'changed::rotate', () => this._restartTimer(),
            'changed::limit-fps', () => {
                this._prepareCopies();
                this._sync();
            },
            'changed::slow-on-battery', () => this._sync(),
            'changed::pause-hidden', () => this._sync(),
            'changed::pause-on-battery', () => this._sync(), this);
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._prepareCopies();
            if (this._player)
                this._showStills(this._shownName);
            this._sendMonitors();
        }, this);
        this._watchFolder();
        if (this._player)
            this._showStills(this.current); // Until the video is there.
    }

    /** Leaves the still of the last wallpaper in place. */
    destroy() {
        this._settings.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._monitor?.cancel();
        for (const id of [this._timerId, this._folderId, this._restartId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._copies.destroy();
        this._coverage.destroy();
        this._battery.destroy();
        this._player?.stop();
        this._player = null;
    }

    /** One of: off, empty, error, battery, hidden, playing. */
    get status() {
        if (!this._settings.get_boolean('active'))
            return 'off';
        if (!this._names.length)
            return 'empty';
        if (this._error || !this._playable.length)
            return 'error';
        if (this._battery.inUse && this._settings.get_boolean('pause-on-battery'))
            return 'battery';
        if (this._coverage.complete && this._settings.get_boolean('pause-hidden'))
            return 'hidden';
        return 'playing';
    }

    get error() {
        return this._error;
    }

    get current() {
        return this._settings.get_string('current');
    }

    get canSkip() {
        return this._playable.length > 1;
    }

    next() {
        const name = pickNext(this._playable, this.current, this._settings.get_boolean('shuffle'), this._seen);
        if (name)
            this._settings.set_string('current', name);
    }

    get _playable() {
        return this._names.filter(n => !this._broken.has(n));
    }

    _watchFolder() {
        this._folder = wallpaperFolder(this._settings);
        this._monitor?.cancel();
        this._monitor = watchFolder(this._folder, () => {
            // Copying a large file sends many signals.
            if (this._folderId)
                GLib.source_remove(this._folderId);
            this._folderId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOLDER_SETTLE_MS, () => {
                this._folderId = 0;
                this._readFolder();
                return GLib.SOURCE_REMOVE;
            });
        });
        this._readFolder();
    }

    _readFolder() {
        this._names = listWallpapers(this._folder);
        this._broken.clear();
        removeOthers(this._names.map(name => this._pathOf(name)));
        this._prepareCopies();
        if (!this._player)
            this._catchUp();
        this._sync();
    }

    /** If a change fell due while logged out or locked, starts with the next one right away. */
    _catchUp() {
        if (!this._settings.get_boolean('active') || !this._settings.get_boolean('rotate') || !this.canSkip ||
            secondsUntilDue(this._settings.get_int64('last-change'), this._settings.get_uint('interval'), now()) > 0)
            return;
        const name = pickNext(this._playable, this.current, this._settings.get_boolean('shuffle'), this._seen);
        // Without a still, the normal wallpaper would show first.
        if (this._monitorList.every(monitor => findStill(this._pathOf(name), monitor)))
            this._settings.set_string('current', name);
    }

    /** Monitors without a picture keep what they have. */
    _showStills(name) {
        const path = this._pathOf(name);
        this._backdrop.setStills(new Map(this._monitorList
            .map(monitor => [monitor.index, findStill(path, monitor)]).filter(([, still]) => still)));
    }

    async _updateStills(shownPath) {
        const name = this._shownName;
        const isShown = () => this._player && this._shownPath === shownPath;
        if (!isShown())
            return; // The next one is on its way.
        // One after the other, because monitors of the same size share a still.
        for (const monitor of this._monitorList) {
            const windowActor = this._backdrop.windowOn(monitor.index);
            if (windowActor)
                await saveStill(this._pathOf(name), monitor, windowActor);
        }
        if (isShown()) {
            this._showStills(name);
            this._backdrop.releaseNormal();
        }
    }

    _prepareCopies() {
        const monitors = this._monitorList;
        const largest = side => Math.max(0, ...monitors.map(m => m[side]));
        this._copies.setTarget(largest('pixelWidth'), largest('pixelHeight'),
            this._settings.get_boolean('limit-fps') ? NORMAL_FPS : 0);
        this._copies.prepare(this._names.map(name => this._pathOf(name)));
    }

    _pathOf(name) {
        return GLib.build_filenamev([this._folder, name]);
    }

    _onCurrentChanged() {
        this._broken.delete(this.current); // Picking a file that failed before tries it again.
        this._settings.set_int64('last-change', now());
        this._sync();
    }

    _restartTimer() {
        this._settings.set_int64('last-change', now());
        this._sync();
    }

    /** Brings everything in line with the settings, the folder, the windows and the battery. */
    _sync() {
        const {status} = this;
        if (['off', 'empty', 'error'].includes(status)) {
            this._stopPlayer();
        } else if (!this._playable.includes(this.current)) {
            // Comes back here through 'changed::current'.
            this._settings.set_string('current', this._playable[0]);
            return;
        } else if (!this._restartId) {
            this._startPlayer();
            this._updatePlayer({
                paused: status !== 'playing',
                // Screens behind windows stand still, even if the wallpaper can be seen on another one.
                frozen: this._settings.get_boolean('pause-hidden') ? this._coverage.covered : [],
                maxFps: this._maxFps,
            });
            this._show(this.current);
        }
        this._scheduleNext(status);
        this.emit('changed');
    }

    get _fadeMs() {
        return this._settings.get_double('fade-seconds') * 1000;
    }

    /** Zero means no limit. */
    get _maxFps() {
        if (this._battery.inUse && this._settings.get_boolean('slow-on-battery'))
            return BATTERY_FPS;
        return this._settings.get_boolean('limit-fps') ? NORMAL_FPS : 0;
    }

    _updatePlayer(state) {
        const text = JSON.stringify(state);
        if (text !== this._playerState)
            this._player.update(state);
        this._playerState = text;
    }

    _show(name) {
        const path = this._copies.find(this._pathOf(name));
        if (path === this._shownPath)
            return;
        this._shownPath = path;
        this._shownName = name;
        this._shownAt = now();
        this._player.show(path, this._fadeMs);
    }

    /** Wakes up at most once a minute, which also keeps the timer right after the computer slept. */
    _scheduleNext(status) {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        // While the wallpaper is hidden there's nothing to see. If a change
        // falls due, it happens when the desktop comes back into view.
        if (!['playing', 'battery'].includes(status) ||
            !this._settings.get_boolean('rotate') || !this.canSkip)
            return;

        const wait = secondsUntilDue(this._settings.get_int64('last-change'),
            this._settings.get_uint('interval'), now());
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Math.clamp(wait, 0, 60), () => {
            this._timerId = 0;
            if (wait <= 60)
                this.next();
            else
                this._scheduleNext(this.status);
            return GLib.SOURCE_REMOVE;
        });
    }

    _startPlayer() {
        if (this._player)
            return;
        this._shownPath = null;
        this._playerState = null;
        this._player = new Player(this._extensionPath);
        this._player.connect('window', (_player, index, actor, fadeMs) =>
            this._backdrop.addWindow(index, actor, fadeMs));
        this._player.connect('failed', (_player, path, message) => {
            console.warn(`Live Wallpaper: can't play ${path}: ${message}`);
            this._onBroken(path);
        });
        this._player.connect('fatal', (_player, message) => {
            this._error = message;
            this._sync();
        });
        this._player.connect('settled', (_player, path) => this._updateStills(path).catch(logError));
        this._player.connect('crashed', (_player, path) => this._onCrashed(path));
        this._sendMonitors();
    }

    _stopPlayer() {
        if (!this._player)
            return;
        this._backdrop.clear();
        this._player.stop(FADE_MS);
        this._player = null;
    }

    get _monitorList() {
        // Sizes are normally in the same units apps use. They are in real pixels only in
        // the physical layout mode, and that's when the shell scales its own interface.
        const physical = St.ThemeContext.get_for_stage(global.stage).scale_factor > 1;
        return Main.layoutManager.monitors.map(({index, width, height}) => {
            const scale = physical ? 1 : global.display.get_monitor_scale(index);
            return {index, width, height, pixelWidth: Math.round(width * scale), pixelHeight: Math.round(height * scale)};
        });
    }

    _sendMonitors() {
        this._player?.setMonitors(this._monitorList);
    }

    _onCrashed(path) {
        console.warn('Live Wallpaper: the renderer stopped unexpectedly');
        if (this._restartId)
            return;
        this._restartId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RESTART_SECONDS, () => {
            this._restartId = 0;
            // A crash right after switching is probably that file's fault, so it isn't tried again.
            if (now() - this._shownAt < QUICK_CRASH_SECONDS && path === this._shownPath) {
                this._onBroken(path);
            } else {
                this._shownPath = null;
                this._sync();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _onBroken(path) {
        if (path !== this._shownPath)
            return; // Not needed anymore.
        const original = this._pathOf(this._shownName);
        if (path === original) {
            this._skip(this._shownName);
        } else {
            this._copies.reject(original);
            this._sync();
        }
    }

    _skip(name) {
        const next = pickNext(this._playable, name, this._settings.get_boolean('shuffle'), this._seen);
        this._broken.add(name);
        if (next && name === this.current)
            this._settings.set_string('current', next);
        else
            this._sync();
    }
}
