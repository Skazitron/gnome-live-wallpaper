// Thumbnails of the wallpapers, for the settings window. Click one to show it on the selected screen.
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop?version=4.0';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

import {listWallpapers, wallpaperFolder, watchFolder} from './playlist.js';

const WIDTH = 168;
const HEIGHT = 95;

// The same thumbnails the Files app makes and uses.
const thumbnails = GnomeDesktop.DesktopThumbnailFactory.new(GnomeDesktop.DesktopThumbnailSize.LARGE);

async function loadThumbnail(path, cancellable) {
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('standard::content-type,time::modified', Gio.FileQueryInfoFlags.NONE, null);
    const uri = file.get_uri();
    const modified = info.get_attribute_uint64('time::modified');
    const saved = thumbnails.lookup(uri, modified);
    if (saved)
        return Gdk.Texture.new_from_filename(saved);
    if (!thumbnails.can_thumbnail(uri, info.get_content_type(), modified))
        return null;

    const pixbuf = await new Promise((resolve, reject) => {
        thumbnails.generate_thumbnail_async(uri, info.get_content_type(), cancellable, (_factory, result) => {
            try {
                resolve(thumbnails.generate_thumbnail_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
    thumbnails.save_thumbnail_async(pixbuf, uri, modified, null, null);
    return Gdk.Texture.new_for_pixbuf(pixbuf);
}

export const Gallery = GObject.registerClass(
class Gallery extends Gtk.Stack {
    _init(settings, screens) {
        super._init({vhomogeneous: false});
        this._settings = settings;
        this._screens = screens;
        this._box = new Gtk.FlowBox({
            selection_mode: Gtk.SelectionMode.NONE,
            homogeneous: true,
            min_children_per_line: 2,
            max_children_per_line: 4,
            column_spacing: 6,
            row_spacing: 6,
        });
        this._empty = new Gtk.Label({
            label: 'Put videos, GIFs or pictures in this folder and they\'ll show up here.',
            css_classes: ['dim-label'],
            wrap: true,
            margin_top: 24,
            margin_bottom: 24,
        });
        this.add_child(this._box);
        this.add_child(this._empty);

        const folderId = settings.connect('changed::folder', () => this._watchFolder());
        const screensId = screens.connect('changed', () => this._markCurrent());
        this.connect('destroy', () => {
            settings.disconnect(folderId);
            screens.disconnect(screensId);
            this._monitor?.cancel();
            this._cancellable.cancel();
        });
        this._watchFolder();
    }

    _watchFolder() {
        this._folder = wallpaperFolder(this._settings);
        this._monitor?.cancel();
        this._monitor = watchFolder(this._folder, event => {
            if (event !== Gio.FileMonitorEvent.CHANGED)
                this._fill();
        });
        this._fill();
    }

    _fill() {
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();
        this._box.remove_all();
        this._tiles = new Map();
        const names = listWallpapers(this._folder);
        names.forEach(name => this._addTile(name));
        this.visible_child = names.length ? this._box : this._empty;
        this._markCurrent();
        this._loadPictures(this._cancellable).catch(console.error);
    }

    _addTile(name) {
        const picture = new Gtk.Picture({
            content_fit: Gtk.ContentFit.COVER,
            width_request: WIDTH,
            height_request: HEIGHT,
            css_classes: ['card'],
            overflow: Gtk.Overflow.HIDDEN,
        });
        const mark = new Gtk.Image({
            icon_name: 'object-select-symbolic',
            css_classes: ['live-wallpaper-mark'],
            halign: Gtk.Align.END,
            valign: Gtk.Align.START,
            margin_top: 6,
            margin_end: 6,
        });
        const overlay = new Gtk.Overlay({child: picture});
        overlay.add_overlay(mark);
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6});
        box.append(overlay);
        box.append(new Gtk.Label({
            label: name.replace(/\.[^.]+$/, ''),
            ellipsize: Pango.EllipsizeMode.MIDDLE,
            max_width_chars: 1,
            hexpand: true,
        }));
        const button = new Gtk.Button({child: box, css_classes: ['flat'], tooltip_text: `Show ${name}`});
        button.connect('clicked', () => {
            this._settings.set_boolean('active', true);
            this._screens.show(name);
        });
        this._box.append(button);
        this._tiles.set(name, {picture, mark});
    }

    _markCurrent() {
        for (const [name, {mark}] of this._tiles)
            mark.visible = name === this._screens.wallpaper;
    }

    /** One at a time, because making a thumbnail of a video is hard work. */
    async _loadPictures(cancellable) {
        for (const [name, {picture}] of this._tiles) {
            try {
                // eslint-disable-next-line no-await-in-loop
                const texture = await loadThumbnail(GLib.build_filenamev([this._folder, name]), cancellable);
                if (cancellable.is_cancelled())
                    return;
                picture.paintable = texture;
            } catch (e) {
                if (cancellable.is_cancelled())
                    return;
                console.warn(`Live Wallpaper: no thumbnail for ${name}: ${e.message}`);
            }
        }
    }
});
