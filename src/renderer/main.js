// Plays one wallpaper in windows that the extension places behind the desktop.
//
// This is a separate process so that decoding never blocks the shell and a broken video
// can't take the desktop down. Every wallpaper gets a new one, because GStreamer doesn't
// give back all video memory when a video closes. Only the end of the process does.
//
// The only argument is a JSON object with `path`, `monitors` and `state`. After that, the
// extension sends one JSON command per line on stdin, and reads one JSON event per line from
// stdout. When stdin closes, this quits.
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';

import {open} from './media.js';

const stdin = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
const stdout = GioUnix.OutputStream.new(1, false);
const loop = new GLib.MainLoop(null, false);

function emit(event, details = {}) {
    stdout.write_all(`${JSON.stringify({event, ...details})}\n`, null);
}

function readCommands(media) {
    stdin.read_line_async(GLib.PRIORITY_DEFAULT, null, (_stream, result) => {
        const [line] = stdin.read_line_finish_utf8(result);
        if (line === null)
            return loop.quit();
        const {command, ...args} = JSON.parse(line);
        if (command === 'opened') // The extension has seen a window open.
            media.opened(args.index);
        else if (command === 'update')
            media.update(args);
        return readCommands(media);
    });
}

Gst.init(null);
if (Gst.ElementFactory.find('waylandsink')) {
    const {path, monitors, state} = JSON.parse(ARGV[0]);
    const media = open(path, monitors, {
        ready: () => emit('ready'),
        failed: message => emit('failed', {message}),
    });
    media.update(state);
    media.load();
    readCommands(media);
    loop.run();
    media.destroy();
} else {
    emit('fatal', {message: 'Install the package gstreamer1.0-plugins-bad'});
}
