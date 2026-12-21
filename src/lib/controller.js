// Decides what plays, where and when. The settings are the source of truth: changing
// `current` or `screens`, here or in the settings window, is what switches the wallpaper.
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {FADE_MS} from './backdrop.js';
import {Battery} from './battery.js';
import {removeOthers} from './cache.js';
import {Copies} from './copies.js';
import {Coverage} from './coverage.js';
import {listWallpapers, secondsUntilDue, wallpaperFolder, watchFolder} from './playlist.js';
import {Player} from './player.js';
import {advance, follows, Mode, nameOn, readChoices, rotation, screenIds, writeChoices} from './screens.js';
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
        this._choices = readChoices(settings);
        this._seen = new Map(); // Of each screen
        this._shown = new Map(); // The {name, path} of each monitor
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
            'changed::screens', () => this._onChoicesChanged(),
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
            if (!this._player)
                return;
            // Perhaps the others got to the wallpaper of a new screen while that was away.
            this._advance((name, id) => id && this._monitorList.some(m => m.id !== id && this._nameOn(m) === name));
            this._showStills();
            this._player.resume();
            this._sync();
        }, this);
        this._watchFolder();
        if (this._player)
            this._showStills(); // Until the video is there.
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

    /** Of the screens that don't follow the timer. See screens.js. */
    get choices() {
        return this._choices;
    }

    /** What's on the screens, each name once. */
    get names() {
        return [...new Set(this._monitorList.map(monitor => this._nameOn(monitor)))];
    }

    get canSkip() {
        const turns = rotation(this._choices, this._playable);
        return this._changing.some(monitor => turns.some(name => name !== this._nameOn(monitor)));
    }

    next() {
        this._advance(() => true);
        this._sync();
    }

    get _playable() {
        return this._names.filter(n => !this._broken.has(n));
    }

    _nameOn({id}) {
        return nameOn(id, this, this._playable);
    }

    /** The monitors that don't always show the same wallpaper. */
    get _changing() {
        return this._monitorList.filter(({id}) =>
            follows(id, this._choices, this._playable) || this._choices.get(id).mode === Mode.OWN);
    }

    /** See advance() in screens.js. */
    _pick(isDue) {
        return advance(this, {
            screens: this._monitorList.map(monitor => monitor.id),
            names: this._names,
            playable: this._playable,
            shuffle: this._settings.get_boolean('shuffle'),
            seenOn: id => {
                if (!this._seen.has(id))
                    this._seen.set(id, new Set());
                return this._seen.get(id);
            },
        }, isDue);
    }

    _advance(isDue) {
        if (this._playable.length)
            this._choose(this._pick(isDue));
    }

    /** Changes both settings before anything reacts to them. */
    _choose({current, choices}) {
        this._isChoosing = true;
        if (current !== this.current)
            this._settings.set_string('current', current);
        if (JSON.stringify([...choices]) !== JSON.stringify([...this._choices]))
            writeChoices(this._settings, choices);
        this._isChoosing = false;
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
        const next = this._pick(() => true);
        // Without a still, the normal wallpaper would show first.
        if (this._monitorList.every(monitor => findStill(this._pathOf(nameOn(monitor.id, next, this._playable)), monitor)))
            this._choose(next);
    }

    /** Monitors without a picture keep what they have. */
    _showStills() {
        this._backdrop.setStills(new Map(this._monitorList
            .map(monitor => [monitor.index, findStill(this._pathOf(this._nameOn(monitor)), monitor)])
            .filter(([, still]) => still)));
    }

    async _updateStills(path, indexes) {
        // If not, the next one is on its way.
        const isShown = ({index}) => this._player && indexes.includes(index) && this._shown.get(index)?.path === path;
        for (const monitor of this._monitorList.filter(isShown)) {
            const windowActor = this._backdrop.windowOn(monitor.index);
            if (windowActor && isShown(monitor))
                await saveStill(this._pathOf(this._shown.get(monitor.index).name), monitor, windowActor);
        }
        if (this._player && this._monitorList.some(isShown)) {
            this._showStills();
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

    _onChoicesChanged() {
        const before = this._choices;
        this._choices = readChoices(this._settings);
        for (const [id, {mode, name}] of this._choices) {
            if (name === before.get(id)?.name)
                continue;
            this._broken.delete(name);
            if (mode === Mode.OWN)
                this._settings.set_int64('last-change', now());
        }
        this._sync();
    }

    _restartTimer() {
        this._settings.set_int64('last-change', now());
        this._sync();
    }

    /** Brings everything in line with the settings, the folder, the windows and the battery. */
    _sync() {
        if (this._isChoosing)
            return;
        const {status} = this;
        if (['off', 'empty', 'error'].includes(status)) {
            this._stopPlayer();
        } else {
            // Files that are gone or don't work make room for others.
            this._advance(name => !this._playable.includes(name));
            if (!this._restartId) {
                this._startPlayer();
                this._updatePlayer({
                    paused: status !== 'playing',
                    frozen: this._frozen,
                    maxFps: this._maxFps,
                });
                this._show();
            }
        }
        this._scheduleNext(status);
        this.emit('changed');
    }

    get _fadeMs() {
        return this._settings.get_double('fade-seconds') * 1000;
    }

    /** Screens behind windows stand still, even if the wallpaper can be seen on another one. */
    get _frozen() {
        return this._settings.get_boolean('pause-hidden') ? this._coverage.covered : [];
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

    _show() {
        const groups = new Map();
        this._shown.clear();
        for (const monitor of this._monitorList) {
            const name = this._nameOn(monitor);
            const path = this._copies.find(this._pathOf(name));
            this._shown.set(monitor.index, {name, path});
            const key = follows(monitor.id, this._choices, this._playable) ? '' : monitor.id;
            if (!groups.has(key))
                groups.set(key, {path, monitors: []});
            groups.get(key).monitors.push(monitor);
        }
        this._player.show([...groups.values()], this._fadeMs);
    }

    /** Wakes up at most once a minute, which also keeps the timer right after the computer slept. */
    _scheduleNext(status) {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        // While the wallpaper is hidden there's nothing to see. If a change
        // falls due, it happens when the desktop comes back into view.
        if (!['playing', 'battery'].includes(status) ||
            this._changing.every(monitor => this._frozen.includes(monitor.index)) ||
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
        this._playerState = null;
        this._player = new Player(this._extensionPath);
        this._player.connect('window', (_player, index, actor, fadeMs) =>
            this._backdrop.addWindow(index, actor, fadeMs));
        this._player.connect('covered', (_player, index, actor) => this._backdrop.removeWindow(index, actor));
        this._player.connect('failed', (_player, path, message) => {
            console.warn(`Live Wallpaper: can't play ${path}: ${message}`);
            this._onBroken(path);
        });
        this._player.connect('fatal', (_player, message) => {
            this._error = message;
            this._sync();
        });
        // One after the other, because monitors of the same size can share a still.
        let stills = Promise.resolve();
        this._player.connect('settled', (_player, path, indexes) => {
            stills = stills.then(() => this._updateStills(path, indexes)).catch(logError);
        });
        this._player.connect('crashed', (_player, path, seconds) => this._onCrashed(path, seconds));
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
        const ids = this._screenIds;
        return Main.layoutManager.monitors.map(({index, width, height}) => {
            const scale = physical ? 1 : global.display.get_monitor_scale(index);
            return {index, id: ids.get(index) ?? '', width, height, pixelWidth: Math.round(width * scale), pixelHeight: Math.round(height * scale)};
        });
    }

    /** If two screens show the same thing, the first one's id counts. */
    get _screenIds() {
        const monitors = global.backend.get_monitor_manager().get_logical_monitors().map(logical => {
            const [monitor] = logical.get_monitors();
            return {
                index: logical.get_number(),
                connector: monitor.get_connector(),
                vendor: monitor.get_vendor(),
                product: monitor.get_product(),
                serial: monitor.get_serial(),
            };
        });
        const ids = screenIds(monitors);
        return new Map(monitors.map(({index}, i) => [index, ids[i]]));
    }

    _onCrashed(path, seconds) {
        console.warn('Live Wallpaper: the renderer stopped unexpectedly');
        if (this._restartId)
            return;
        this._restartId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RESTART_SECONDS, () => {
            this._restartId = 0;
            // A crash right after switching is probably that file's fault, so it isn't tried again.
            if (seconds < QUICK_CRASH_SECONDS)
                this._onBroken(path);
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onBroken(path) {
        const shown = [...this._shown.values()].find(s => s.path === path);
        if (!shown)
            return; // Not needed anymore.
        const original = this._pathOf(shown.name);
        if (path === original)
            this._broken.add(shown.name);
        else
            this._copies.reject(original);
        this._sync();
    }
}
