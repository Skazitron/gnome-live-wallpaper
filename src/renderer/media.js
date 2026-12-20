// Something to show: a looping video or a still picture, in one window per monitor.
//
// The windows come from GStreamer's own Wayland sink and not from a toolkit. That takes about
// a fifth of the memory, and decoded frames still go to the shell without being copied.
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';

const LOAD_TIMEOUT_SECONDS = 10;
// Video only, so no sound or subtitles.
const PLAY_FLAG_VIDEO = 1 << 0;
// Hands decoded frames straight to the GPU. Without it some videos are copied and converted on the CPU.
const PLAY_FLAG_NATIVE_VIDEO = 1 << 6;
// Without one, a paused window would hold up the frames for the others.
const QUEUE = 'queue max-size-buffers=1 max-size-bytes=0 max-size-time=0';
const NO_LIMIT = 2147483647;
// Skipping frames in a video that's only a bit faster than the limit would make it stutter.
const LIMIT_MARGIN = 1.5;

/**
 * Calls ready() once all windows are open, or failed(message). Until then, the caller
 * must pass on that a window has opened by calling opened(index).
 */
export function open(path, monitors, callbacks) {
    const [type] = Gio.content_type_guess(path, null);
    const still = type.startsWith('image/') && type !== 'image/gif';
    return still ? new Still(path, monitors, callbacks) : new Video(path, type, monitors, callbacks);
}

const sink = index =>
    `waylandsink name=sink${index} async=false force-aspect-ratio=false enable-last-sample=false`;

class Media {
    constructor(path, monitors, {ready, failed}) {
        this._path = path;
        this._monitors = monitors;
        this._ready = ready;
        this._failed = failed;
        this._state = null;
        this._unopened = monitors.map(m => m.index);
        this._isOpen = false;
    }

    load() {
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOAD_TIMEOUT_SECONDS, () => {
            this._timeoutId = 0;
            this._fail('Took too long to load');
            return GLib.SOURCE_REMOVE;
        });
    }

    opened(index) {
        if (index !== this._unopened[0])
            return;
        this._unopened.shift();
        this._openNext();
    }

    /** `paused`, `frozen` (monitors to stand still on) and `maxFps` (0 for no limit). */
    update(state) {
        this._state = state;
        if (this._isOpen)
            this._apply();
    }

    destroy() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._stop();
    }

    /** A sink opens its window when it gets its first frame, and names it after the program. */
    _openNext() {
        if (this._unopened.length) {
            const [index] = this._unopened;
            GLib.set_prgname(`live-wallpaper-${index}`);
            this._feed(index);
            return;
        }
        GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._isOpen = true;
        this._apply();
        this._ready();
    }

    _fail(message) {
        this.destroy();
        this._failed(message);
    }
}

class Still extends Media {
    load() {
        super.load();
        this._cancellable = new Gio.Cancellable();
        this._decode().then(() => this._openNext()).catch(e => {
            if (!this._cancellable.is_cancelled())
                this._fail(e.message);
        });
    }

    async _decode() {
        const stream = await new Promise((resolve, reject) => {
            Gio.File.new_for_path(this._path).read_async(GLib.PRIORITY_DEFAULT, this._cancellable, (file, res) => {
                try {
                    resolve(file.read_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        // Decoded off the main thread, so the wallpaper on screen keeps moving.
        const picture = await new Promise((resolve, reject) => {
            GdkPixbuf.Pixbuf.new_from_stream_async(stream, this._cancellable, (_source, res) => {
                try {
                    resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res).apply_embedded_orientation());
                } catch (e) {
                    reject(e);
                }
            });
        });
        this._player = Gst.parse_launch(this._monitors.map(({index}) =>
            `appsrc name=source${index} ! videoconvert ! ${sink(index)} sync=false`).join(' '));
        this._buffers = new Map(this._monitors.map(m => [m.index, this._fit(picture, m)]));
        this._player.set_state(Gst.State.PLAYING);
    }

    /** Exactly the pixels the monitor shows, so nothing bigger stays in memory. */
    _fit(picture, {index, pixelWidth, pixelHeight}) {
        const scale = Math.max(pixelWidth / picture.width, pixelHeight / picture.height);
        const [width, height] = [Math.round(pixelWidth / scale), Math.round(pixelHeight / scale)];
        const part = picture.new_subpixbuf(Math.floor((picture.width - width) / 2),
            Math.floor((picture.height - height) / 2), width, height);
        // Transparent parts become black. The fourth byte makes every row a whole number of words.
        const pixels = part.composite_color_simple(pixelWidth, pixelHeight, GdkPixbuf.InterpType.BILINEAR,
            255, 8, 0, 0).add_alpha(false, 0, 0, 0);
        this._player.get_by_name(`source${index}`).caps = Gst.Caps.from_string('video/x-raw,format=RGBx,' +
            `width=${pixelWidth},height=${pixelHeight},framerate=0/1,colorimetry=sRGB`);
        return Gst.Buffer.new_wrapped_bytes(pixels.read_pixel_bytes());
    }

    _feed(index) {
        this._player.get_by_name(`source${index}`).emit('push-buffer', this._buffers.get(index));
        this._buffers.delete(index);
    }

    _apply() {}

    _stop() {
        this._cancellable?.cancel();
        this._player?.set_state(Gst.State.NULL);
        this._player = null;
        this._buffers = null;
    }
}

// Decoding transparency takes a second decoder and copies every frame to the CPU and back,
// also for the many videos that have an alpha channel but no transparent parts.
const ALPHA_DECODERS = ['vavp8alphadecodebin', 'vavp9alphadecodebin', 'vp8alphadecodebin', 'vp9alphadecodebin'];

function chooseDecoders() {
    const registry = Gst.Registry.get();
    const avoid = ALPHA_DECODERS.map(name => registry.find_feature(name, Gst.ElementFactory.$gtype)).filter(Boolean);
    // With an integrated GPU to decode on, a laptop's NVIDIA GPU can stay asleep.
    if (registry.get_feature_list_by_plugin('va').length) {
        for (const plugin of ['nvcodec', 'vulkan'])
            avoid.push(...registry.get_feature_list_by_plugin(plugin));
    }
    avoid.forEach(feature => feature.set_rank(Gst.Rank.NONE));
}

class Video extends Media {
    constructor(path, type, monitors, callbacks) {
        super(path, monitors, callbacks);
        // The GIF demuxer loses track of time when it loops by segment.
        this._gapless = type !== 'image/gif';

        chooseDecoders();
        // One decoder for all windows. Every window has a gate, which is closed until it's that
        // window's turn to open, and whenever it should stand still. The probe gets the first
        // frame, which tells how to crop the video before any window opens.
        this._output = Gst.parse_bin_from_description(
            `videorate name=limiter drop-only=true ! tee name=frames ${
                monitors.map(({index}) => `frames. ! ${QUEUE} ! identity name=gate${index} drop-probability=1 ! ` +
                    `videocrop name=crop${index} ! ${sink(index)}`).join(' ')
            } frames. ! ${QUEUE} ! fakevideosink name=probe sync=false enable-last-sample=false`, true);
        this._player = Gst.ElementFactory.make('playbin3', null);
        this._player.flags = PLAY_FLAG_VIDEO | PLAY_FLAG_NATIVE_VIDEO;
        this._player.video_sink = this._output;
        this._player.uri = GLib.filename_to_uri(path, null);

        this._bus = this._player.get_bus();
        this._bus.add_signal_watch();
        this._messageId = this._bus.connect('message', (_bus, message) => this._onMessage(message));
    }

    load() {
        super.load();
        this._player.set_state(Gst.State.PAUSED);
    }

    _feed(index) {
        this._output.get_by_name(`gate${index}`).drop_probability = 0;
        // Back to the first frame, because it can be a while until the next one. This also
        // starts a segment, which can loop without a gap.
        if (!this._rewind(Gst.SeekFlags.FLUSH))
            this._player.set_state(Gst.State.PLAYING);
    }

    _apply() {
        const {paused, frozen, maxFps} = this._state;
        for (const {index} of this._monitors)
            this._output.get_by_name(`gate${index}`).drop_probability = frozen.includes(index) ? 1 : 0;
        const limit = maxFps && this._fps > maxFps * LIMIT_MARGIN ? maxFps : NO_LIMIT;
        const limiter = this._output.get_by_name('limiter');
        if (limiter.max_rate !== limit)
            limiter.max_rate = limit;
        this._player.set_state(paused ? Gst.State.PAUSED : Gst.State.PLAYING);
    }

    _stop() {
        if (!this._player)
            return;
        this._bus.disconnect(this._messageId);
        this._bus.remove_signal_watch();
        this._player.set_state(Gst.State.NULL);
        this._player = null;
        this._output = null;
        this._bus = null;
    }

    _onMessage(message) {
        switch (message.type) {
        case Gst.MessageType.ASYNC_DONE:
            if (this._measured)
                break;
            // The first frame is in.
            this._measured = true;
            // Or it'd wait for another one after every pause, and hold up the rest.
            this._output.get_by_name('probe').async = false;
            if (this._measure())
                this._openNext();
            else
                this._fail('There is no picture in it');
            break;
        case Gst.MessageType.SEGMENT_DONE:
            this._rewind(Gst.SeekFlags.NONE);
            break;
        case Gst.MessageType.EOS:
            if (!this._rewind(Gst.SeekFlags.FLUSH)) {
                // Not seekable, so play it again from the top.
                this._player.set_state(Gst.State.READY);
                this._player.set_state(Gst.State.PLAYING);
            }
            break;
        case Gst.MessageType.ERROR:
            if (!this._measured && this._player.flags & PLAY_FLAG_NATIVE_VIDEO) {
                // Perhaps a pixel format that does need converting.
                this._player.set_state(Gst.State.NULL);
                this._player.flags = PLAY_FLAG_VIDEO;
                this._player.set_state(Gst.State.PAUSED);
            } else {
                this._fail(message.parse_error()[0].message);
            }
            break;
        }
    }

    /** Reads the frame rate, and crops the video to the shape of each monitor. False if there's no video. */
    _measure() {
        const caps = this._output.get_by_name('probe').get_static_pad('sink').get_current_caps()?.get_structure(0);
        if (!caps)
            return false;
        const [, width] = caps.get_int('width');
        const [, height] = caps.get_int('height');
        const [hasAspect, aspectX, aspectY] = caps.get_fraction('pixel-aspect-ratio');
        const [hasRate, frames, seconds] = caps.get_fraction('framerate');
        this._fps = hasRate && seconds ? frames / seconds : 0;
        const pixelAspect = hasAspect ? aspectX / aspectY : 1;
        // Half of what's too much, in even numbers, because colours are stored per two pixels.
        const margin = (size, wanted) => Math.max(0, Math.round((size - wanted) / 4) * 2);
        for (const monitor of this._monitors) {
            const aspect = monitor.width / monitor.height / pixelAspect;
            const crop = this._output.get_by_name(`crop${monitor.index}`);
            crop.left = crop.right = margin(width, height * aspect);
            crop.top = crop.bottom = margin(height, width / aspect);
        }
        return true;
    }

    _rewind(flags) {
        if (this._gapless)
            flags |= Gst.SeekFlags.SEGMENT;
        return this._player.seek(1, Gst.Format.TIME, flags, Gst.SeekType.SET, 0, Gst.SeekType.NONE, 0);
    }
}
