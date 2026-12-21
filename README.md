# Live Wallpaper

A GNOME Shell extension that plays videos, GIFs and pictures as the desktop wallpaper, and fades to
another one every few minutes. Works in the overview and behind desktop icons, and every screen can
have its own wallpaper.

It's made to cost little: it pauses when windows cover the desktop, decodes on the graphics card
where it can, and lets the NVIDIA card sleep on laptops that have two.

## Requirements

- GNOME Shell 50. Other versions aren't supported yet.
- GStreamer with its "good" and "bad" plugins. `ffmpeg` is optional, for making lighter copies of
  videos.

On Ubuntu:

```sh
sudo apt install gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
  gstreamer1.0-plugins-extra gstreamer1.0-libav ffmpeg
```

The "extra" package is what lets the graphics card do the decoding.

So far it has only been tried on Ubuntu 26.04 with Intel graphics.

## Install

```sh
git clone https://github.com/Skazitron/gnome-live-wallpaper.git
cd gnome-live-wallpaper
./install.sh
```

Then log out and back in. To update, run `git pull` and `./install.sh`, and log in again.

## Use

- **Add wallpapers:** put files in `~/Videos/Live Wallpapers`, or pick another folder in the
  settings. New files are picked up right away. Anything GStreamer can play works, without sound.
  No wallpapers are included.
- **Controls:** the Wallpaper button in the system menu turns it on and off. Its arrow opens a menu
  to skip to the next one and to stop changing.
- **Several screens:** they all show the same wallpaper, unless you pick a screen in the settings and
  change that. *Its own rotation* changes along with the others, but to a different wallpaper.
  *Always this one* keeps the one you click, such as a picture on one screen while the other one is
  live. The choice stays with the screen when you unplug it.
- **Settings:** in that menu, or in the Extensions app. Minutes between wallpapers (1 to 1440),
  random order, length of the fade, and when to pause.
- **Turn off completely:** `gnome-extensions disable live-wallpaper@local`
- **Remove:** `gnome-extensions uninstall live-wallpaper@local`

Your normal wallpaper isn't changed. It shows when this is off, and on the lock screen.

## Good to know

- It stands still on screens where windows cover it, and pauses when they all are. If it was due
  to change in the meantime, it changes when the desktop comes back into view.
- Videos faster than 45 frames per second are shown at about 30. On battery, videos faster than
  22 are shown at about 15. Both have a switch in the settings, and so does pausing on battery.
- For videos where it helps, it makes a lighter copy in `~/.cache/live-wallpaper`: without repeated
  frames, no larger than the screen, and GIFs as real video. That happens once, in the background,
  for videos of up to a minute. Your own files are never changed, and the copies can be deleted.
- The timer counts real time, so locking the screen or sleeping doesn't restart it.
- Your normal wallpaper doesn't show while this is on, not even while logging in or out: a still of
  the live one takes its place. Only a new wallpaper's very first time is different, because there's
  no still of it yet. The lock screen keeps its own background.
- A file that can't be played is skipped until something in the folder changes, or you pick it.
- Wallpapers are cropped to fill the screen. A video that several screens share is decoded only once.
  Two different videos cost about as much as both of them on their own.
- A wallpaper that's always on one screen doesn't come up on the others. If its file goes away, the
  screen goes along with the others until it's back.

## How it works

Every wallpaper plays in its own small program (`src/renderer`), so a bad video can't freeze or
crash the desktop. It opens a window on each screen it's for, which the extension keeps below
everything else.
To change wallpapers, the shell fades the new windows in over the old ones, and then the old program
ends. The overview and the workspace animation get copies of those windows.

Once a wallpaper has faded in, the extension saves a picture of it and gives that to the shell in
place of the normal wallpaper. It shows whenever no video is open. While the screen is locked, the
extension stays enabled only to keep that picture there.

What keeps it cheap:

- The cost depends mostly on the number of frames shown, so the copies leave out the repeated ones.
- Decoded frames go straight to the shell without being copied or drawn on the way.
- The windows come from GStreamer's `waylandsink`. A toolkit such as GTK would take three times the
  RAM and four times the graphics memory.
- GStreamer 1.28 doesn't give back all graphics memory when a video closes. Ending the program does.
- A still is as large as the screen. A 4K wallpaper takes four times the graphics memory, and the
  shell can let go of it.
- The desktop shows the window itself and not a copy, so the shell skips whatever it covers and
  whatever covers it.
- On laptops with two graphics cards, it uses the integrated one, so the NVIDIA one can sleep.

`tests/run.sh cost` measures it. Run it before and after changing anything here.

| File | Purpose |
|---|---|
| `src/lib/controller.js` | Decides what plays, where and when |
| `src/lib/screens.js` | Which wallpaper goes on which screen |
| `src/lib/playlist.js` | Lists the folder, picks the next wallpaper, works out the timer |
| `src/lib/player.js` | Changes from one renderer to the next, keeps their windows at the bottom |
| `src/lib/rendererProcess.js` | Starts a renderer, talks to it, puts its windows in place |
| `src/lib/copies.js`, `prepare.sh` | Makes and finds the lighter copies |
| `src/lib/stills.js` | Makes and finds the stills |
| `src/lib/cache.js` | Where both are kept, and when they're removed |
| `src/lib/backdrop.js` | Shows the renderer's windows as the wallpaper, and the stills below them |
| `src/lib/coverage.js`, `battery.js` | Where and when to pause |
| `src/lib/quickToggle.js` | Button in the system menu |
| `src/prefs.js`, `src/lib/screenRows.js`, `gallery.js` | Settings window |
| `src/renderer/main.js` | The renderer: plays one wallpaper |
| `src/renderer/media.js` | Loops a video or shows a picture, in one window per screen |

## Tests

`tests/run.sh` runs the extension in hidden GNOME sessions with made-up clips, and checks the
colours on the screen. It needs `ffmpeg` and `bubblewrap`. `tests/run.sh timer` runs one scenario, and
`CLIPS=~/Videos/Live\ Wallpapers OUT=/tmp/looks tests/run.sh looks` takes screenshots.

When a new GNOME version comes out, run the tests on it, then add its number to `shell-version`
in `src/metadata.json`.

## License

[Apache License 2.0](LICENSE)
