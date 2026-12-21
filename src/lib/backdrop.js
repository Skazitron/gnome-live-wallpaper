// Shows the renderer's windows as the wallpaper. On the desktop, that's the windows themselves:
// the shell then skips the normal wallpaper below them, and any part that's behind other windows.
// The other backgrounds it draws, such as the workspaces in the overview, get copies on top.
// Below all of them is a still of the wallpaper instead of the normal one. See stills.js.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {BackgroundManager} from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const FADE_MS = 500; // To and from the normal wallpaper

// An actor with an effect is drawn into a texture first, starting 2 pixels in from the
// top left. See _clutter_actor_box_enlarge_for_effects() in Mutter.
const TEXTURE_OFFSET = 2;

// The overview rounds the corners of its backgrounds. This does the same for the live one.
const RoundedCorners = GObject.registerClass(
class RoundedCorners extends Shell.GLSLEffect {
    vfunc_build_pipeline() {
        // Works in pixels of the full-size monitor, like the shell does for its own backgrounds.
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, `
            uniform vec2 size;
            uniform vec2 offset;
            uniform vec4 bounds; // left, top, right, bottom
            uniform float radius;`, `
            vec2 position = cogl_tex_coord0_in.xy * size - offset;
            vec2 middle = (bounds.xy + bounds.zw) / 2.0;
            vec2 corner = abs(position - middle) - (bounds.zw - bounds.xy) / 2.0 + radius;
            float outside = length(max(corner, 0.0)) + min(max(corner.x, corner.y), 0.0) - radius;
            cogl_color_out *= clamp(0.5 - outside, 0.0, 1.0);`, false);
    }

    update(monitorIndex, radius) {
        this._monitorIndex = monitorIndex;
        this._radius = radius;
        this.queue_repaint();
    }

    vfunc_paint_target(...args) {
        const actor = this.get_actor();
        const density = Math.ceil(actor.get_resource_scale());
        const [, textureWidth, textureHeight] = this.get_target_size();
        const monitor = Main.layoutManager.monitors[this._monitorIndex];
        const area = Main.layoutManager.getWorkAreaForMonitor(this._monitorIndex);
        const [scaleX, scaleY] = [monitor.width / actor.width, monitor.height / actor.height];
        const [left, top] = [area.x - monitor.x, area.y - monitor.y];
        this._set('size', [textureWidth / density * scaleX, textureHeight / density * scaleY]);
        this._set('offset', [TEXTURE_OFFSET * scaleX, TEXTURE_OFFSET * scaleY]);
        // One pixel extra on every side, so rounding errors never uncover the normal wallpaper.
        this._set('bounds', [left - scaleX, top - scaleY,
            left + area.width + scaleX, top + area.height + scaleY]);
        this._set('radius', [this._radius]);
        super.vfunc_paint_target(...args);
    }

    _set(name, values) {
        this.set_uniform_float(this.get_uniform_location(name), values.length, values);
    }
});

function fade(actor, opacity, duration, onComplete) {
    // Fades a window as a whole. Otherwise the black behind the video would shine through.
    actor.offscreen_redirect = Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY;
    actor.remove_all_transitions();
    actor.ease({opacity, duration, mode: Clutter.AnimationMode.LINEAR, onComplete});
    // The shell keeps the flattened picture between frames, and sometimes it's an empty one.
    actor.get_transition('opacity')?.connect('new-frame', () => actor.queue_redraw());
}

const Layer = GObject.registerClass(
class Layer extends Clutter.Actor {
    _init(background) {
        super._init({
            layout_manager: new Clutter.BinLayout(),
            // Fills the background without asking for any room, which would distort the overview.
            x_expand: true,
            y_expand: true,
            width: 0,
            height: 0,
        });
        this._background = background;
        background.layout_manager = new Clutter.BinLayout();
        background.add_child(this);
        background.content.connectObject('notify::rounded-clip-radius', () => this._updateCorners(), this);
        this._updateCorners();
    }

    get monitorIndex() {
        return this._background.monitor;
    }

    /** Fades in a copy of a window on top of the previous one. */
    show(windowActor, duration) {
        const copy = new Clutter.Clone({source: windowActor, x_expand: true, y_expand: true, opacity: 0});
        windowActor.connectObject('destroy', () => copy.destroy(), copy);
        this.add_child(copy);
        fade(copy, 255, duration);
    }

    /** Removes the copy of a window. */
    remove(windowActor) {
        this.get_children().filter(copy => copy.source === windowActor).forEach(copy => copy.destroy());
    }

    clear(duration) {
        this.get_children().forEach(copy => fade(copy, 0, duration, () => copy.destroy()));
    }

    _updateCorners() {
        const radius = this._background.content.rounded_clip_radius;
        if (radius > 0 && !this._corners) {
            this._corners = new RoundedCorners();
            this.add_effect(this._corners);
        } else if (!radius && this._corners) {
            this.remove_effect(this._corners);
            this._corners = null;
        }
        this._corners?.update(this.monitorIndex, radius);
    }
});

/** Does what BackgroundManager expects of the shell's own Background class. */
const StillBackground = GObject.registerClass({
    Signals: {'loaded': {}, 'bg-changed': {}},
}, class StillBackground extends Meta.Background {
    _init(path) {
        super._init({meta_display: global.display});
        this.path = path;
        const file = Gio.File.new_for_path(path);
        this.set_file(file, GDesktopEnums.BackgroundStyle.ZOOM);
        const image = Meta.BackgroundImageCache.get_default().load(file);
        this.isLoaded = image.is_loaded();
        this.isBroken = false;
        if (this.isLoaded)
            return;
        const id = image.connect('loaded', () => {
            image.disconnect(id);
            this.isLoaded = true;
            this.isBroken = !image.get_success();
            this.emit('loaded');
        });
    }
});

const isLockScreen = manager => manager._container.style_class === 'screen-shield-background';

export class Backdrop {
    constructor() {
        this._layers = new Set();
        this._windows = new Map(); // Of each monitor, oldest first
        this._stills = new Map(); // Of each monitor
        this._injections = new InjectionManager();

        const backdrop = this;
        this._injections.overrideMethod(BackgroundManager.prototype, '_createBackgroundActor',
            original => function () {
                if (isLockScreen(this))
                    return original.call(this);
                const source = this._backgroundSource;
                this._backgroundSource = {
                    getBackground: index => backdrop._stills.get(index) ?? source.getBackground(index),
                };
                const background = original.call(this);
                this._backgroundSource = source;
                if (this._container !== Main.layoutManager._backgroundGroup)
                    backdrop._addLayer(background);
                return background;
            });
        this._injections.overrideMethod(BackgroundManager.prototype, '_swapBackgroundActor',
            original => function () {
                const previous = this.backgroundActor;
                original.call(this);
                // The shell fades from one to the other. A still should be there at once.
                if (this.backgroundActor.content.background instanceof StillBackground &&
                    !Main.layoutManager.screenTransition.visible)
                    previous.destroy();
            });
    }

    destroy() {
        this._injections.clear();
        this._clearStills();
        this._layers.forEach(layer => layer.destroy());
        this._layers.clear();
        this._forgetWindows();
    }

    /** Fades in a window as the wallpaper of a monitor, on top of the previous one. */
    addWindow(monitorIndex, windowActor, duration) {
        const windows = this._windowsOn(monitorIndex);
        if (!windows.length)
            duration = FADE_MS;
        this._windows.set(monitorIndex, [...windows, windowActor]);
        windowActor.connectObject('destroy', () => this._forgetWindow(monitorIndex, windowActor), this);
        fade(windowActor, 255, duration);
        for (const layer of this._layers) {
            if (layer.monitorIndex === monitorIndex)
                layer.show(windowActor, duration);
        }
    }

    /** Hides a window that a newer one covers. */
    removeWindow(monitorIndex, windowActor) {
        windowActor.disconnectObject(this);
        this._forgetWindow(monitorIndex, windowActor);
        windowActor.hide();
        this._layers.forEach(layer => layer.remove(windowActor));
    }

    /** Fades back to the normal wallpaper. */
    clear() {
        [...this._windows.values()].flat().forEach(windowActor => fade(windowActor, 0, FADE_MS));
        this._forgetWindows();
        this._layers.forEach(layer => layer.clear(FADE_MS));
        this._clearStills();
    }

    /** The newest window on a monitor, if there is one. */
    windowOn(monitorIndex) {
        return this._windowsOn(monitorIndex).at(-1);
    }

    /** Replaces the normal wallpaper. Takes a Map of monitors to picture files. */
    setStills(paths) {
        for (const [index, path] of paths) {
            if (this._stills.get(index)?.path === path)
                continue;
            const still = new StillBackground(path);
            this._stills.set(index, still);
            still.connect('loaded', () => {
                if (!still.isBroken)
                    return;
                GLib.unlink(path); // A new one is made the next time.
                if (this._stills.get(index) === still) {
                    this._stills.delete(index);
                    this._updateBackgrounds();
                }
            });
        }
        this._updateBackgrounds();
    }

    /** The shell keeps the last wallpaper the lock screen used, which can take a lot of graphics memory. */
    releaseNormal() {
        const managers = Main.layoutManager._bgManagers;
        if (managers.every((_manager, index) => this._stills.has(index)))
            managers[0]?._backgroundSource._backgrounds.forEach(background => background.emit('bg-changed'));
    }

    _clearStills() {
        this._stills.clear();
        this._updateBackgrounds();
    }

    /** Makes the shell replace its backgrounds where the still has changed. */
    _updateBackgrounds() {
        Main.layoutManager._bgManagers.forEach((manager, index) => {
            const {background} = (manager._newBackgroundActor ?? manager.backgroundActor).content;
            const still = this._stills.get(index);
            if (still ? background !== still : background instanceof StillBackground)
                background.emit('bg-changed');
        });
    }

    _windowsOn(monitorIndex) {
        return this._windows.get(monitorIndex) ?? [];
    }

    _forgetWindow(monitorIndex, windowActor) {
        this._windows.set(monitorIndex, this._windowsOn(monitorIndex).filter(a => a !== windowActor));
    }

    _forgetWindows() {
        [...this._windows.values()].flat().forEach(windowActor => windowActor.disconnectObject(this));
        this._windows.clear();
    }

    _addLayer(background) {
        const layer = new Layer(background);
        this._layers.add(layer);
        layer.connect('destroy', () => this._layers.delete(layer));
        this._windowsOn(layer.monitorIndex).forEach(windowActor => layer.show(windowActor, 0));
    }
}
