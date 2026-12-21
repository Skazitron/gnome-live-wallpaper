#!/usr/bin/env bash
# Tests the extension in throwaway headless GNOME Shells. Nothing here touches the real session.
# They can't even see its processes, because the desktop icons extension stops all others of its kind.
# Usage: tests/run.sh [scenario...]
# Scenarios: desktop ubuntu monitors lock ubuntu-lock timer failures reference fade stress copies login ubuntu-login screens looks. Without any, runs all but looks and cost.
# Optional: SCALE=1.25 to test `reference` on a scaled display, OUT=folder for logs and screenshots, CLIPS=folder of wallpapers for `looks` and `cost`, NORMAL=picture for the normal wallpaper.
set -euo pipefail
export ROOT=$(cd "$(dirname "$0")/.." && pwd)
out=${OUT:-$(mktemp -d)}
mkdir -p "$out"; out=$(cd "$out" && pwd)

if [ $# -ne 1 ]; then
  gjs -m "$ROOT/tests/playlist.test.js"
  gjs -m "$ROOT/tests/screens.test.js"
  [ $# -gt 0 ] || set -- desktop ubuntu monitors lock ubuntu-lock timer failures reference fade stress copies login ubuntu-login screens
  export CLIPS=${CLIPS:-$("$ROOT/tests/make-clips.sh" "$out/clips")}
  # Four at a time, because the system limits how many programs can watch files.
  printf '%s\n' "$@" | OUT="$out" xargs -P 4 -I{} sh -c '"$0" {} > "$OUT/{}.txt" 2>&1' "$0" || true
  for s in "$@"; do echo "=== $s"; cat "$out/$s.txt"; done
  echo "Logs and screenshots: $out"
  ! grep -qE '^FAIL|stopped early|JS ERROR' $(printf "$out/%s.txt " "$@")
  exit
fi

scenario=$1
export CLIPS=${CLIPS:-$("$ROOT/tests/make-clips.sh" "$out/clips")}
export TEST_OUT="$out/$scenario"; rm -rf "$TEST_OUT"; mkdir -p "$TEST_OUT"
home=$(mktemp -d); trap 'rm -rf "$home"' EXIT
ext="$home/data/gnome-shell/extensions"
export FOLDER="$home/Videos/Live Wallpapers"
[ "$scenario" = failures ] && FOLDER="$home/wallpapers"
mkdir -p "$ext" "$FOLDER" "$home/Desktop" "$home"/{config,cache} && mkdir -m 700 "$home/run"
cp -r "$ROOT/src" "$ext/live-wallpaper@local"; cp -r "$ROOT/tests/driver@local" "$ext/"
glib-compile-schemas --strict "$ext/live-wallpaper@local/schemas"

sandbox="bwrap --dev-bind / / --proc /proc --unshare-pid --die-with-parent --"
export ROUNDS=1 MODE=user SCENARIO=$scenario MONITORS="--virtual-monitor 1280x800 --virtual-monitor 1024x768"
case $scenario in
  desktop|monitors|lock) cp "$CLIPS"/{a,b}-* "$FOLDER";;
  ubuntu) cp "$CLIPS"/{a,b}-* "$FOLDER"; MODE=ubuntu SCENARIO=desktop;;
  ubuntu-lock) cp "$CLIPS"/{a,b}-* "$FOLDER"; MODE=ubuntu SCENARIO=lock;;
  fade) cp "$CLIPS"/dark-* "$FOLDER";;
  stress) cp "$CLIPS"/{a,b,d,dark,e,f,h}-* "$FOLDER";;
  login) cp "$CLIPS"/{a,b}-* "$FOLDER"; ROUNDS="1 2";;
  ubuntu-login) cp "$CLIPS"/{a,b}-* "$FOLDER"; MODE=ubuntu SCENARIO=login ROUNDS="1 2"
    MONITORS="--virtual-monitor 1280x720 --virtual-monitor 1280x720";; # The same size, so they share stills
  copies) cp "$CLIPS"/{a,b,repeats}* "$FOLDER";;
  timer) cp "$CLIPS"/{a,b,d}-* "$FOLDER";;
  screens) cp "$CLIPS"/{a,b,e}-* "$FOLDER";;
  failures)
    head -c 20000 /dev/urandom > "$FOLDER/a-broken.mp4"; cp "$CLIPS/sound.webm" "$FOLDER/b-sound.webm"
    cp "$CLIPS/b-green.webm" "$FOLDER/c-green.webm"; echo no > "$FOLDER/g-broken.png"
    cp "$CLIPS"/{e,f,h}-* "$FOLDER";;
  reference) cp "$CLIPS/reference.png" "$FOLDER"; cp "$CLIPS/reference.png" "$home/normal.png"; MONITORS="--virtual-monitor ${SCALE:+2560x1440}"
    [ -n "${SCALE:-}" ] || MONITORS="--virtual-monitor 1280x720";;
  cost) cp "$CLIPS"/* "$FOLDER"; MODE=ubuntu MONITORS="--virtual-monitor 1920x1080 --virtual-monitor 1920x1080";;
  looks) cp "$CLIPS"/* "$FOLDER"; MONITORS="--virtual-monitor 1920x1080 --virtual-monitor 1920x1080"
    sandbox=;; # Thumbnails are made in one of their own, which doesn't work inside another.
esac

export HOME=$home XDG_DATA_HOME=$home/data XDG_CONFIG_HOME=$home/config XDG_CACHE_HOME=$home/cache \
  XDG_RUNTIME_DIR=$home/run GSETTINGS_BACKEND=keyfile GSETTINGS_SCHEMA_DIR=$ext/live-wallpaper@local/schemas GIO_USE_VFS=local NO_AT_BRIDGE=1 \
  DISPLAY_NAME=live-wallpaper-$scenario
[ "$SCENARIO" != desktop ] || export MUTTER_DEBUG=render
unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS GNOME_SHELL_SESSION_MODE
# Only the service the settings window needs. Without this, every session starts a dozen helper
# daemons, and a few sessions at once use up the system's limit on file watchers.
mkdir "$home/services"; cp /usr/share/dbus-1/services/org.gnome.Shell.Extensions.service "$home/services/"
cat > "$home/bus.conf" <<XML
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$home/run</listen>
  <servicedir>$home/services</servicedir>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/>
  </policy>
</busconfig>
XML
$sandbox dbus-run-session --config-file="$home/bus.conf" -- bash -c '
  set() { gsettings set "$@"; }
  set org.gnome.shell enabled-extensions "[\"live-wallpaper@local\", \"driver@local\"]"
  set org.gnome.shell welcome-dialog-last-shown-version 99
  set org.gnome.desktop.background picture-options none
  set org.gnome.desktop.background primary-color "#ff00ff"
  [ $SCENARIO != reference ] || { set org.gnome.desktop.background picture-options zoom
    set org.gnome.desktop.background picture-uri-dark "file://$HOME/normal.png"; }
  [ -z "${NORMAL:-}" ] || { set org.gnome.desktop.background picture-options zoom
    set org.gnome.desktop.background picture-uri-dark "file://$NORMAL"; }
  set org.gnome.desktop.interface color-scheme prefer-dark
  [ $SCENARIO != failures ] || set org.gnome.shell.extensions.live-wallpaper folder "$FOLDER"
  dbus-update-activation-environment WAYLAND_DISPLAY=$DISPLAY_NAME GDK_BACKEND=wayland
  for ROUND in $ROUNDS; do
    export ROUND
    timeout 100 gnome-shell --mode="$MODE" --headless --no-x11 $MONITORS --wayland-display $DISPLAY_NAME || true
  done' \
  > "$TEST_OUT/shell.log" 2>&1 || true

[ -f "$TEST_OUT/results.txt" ] || { echo "The test shell stopped early. See $TEST_OUT/shell.log"; exit 1; }
if [ "$SCENARIO" = desktop ]; then
  # Nothing here fills the screen but the wallpaper. These come after a window has been picked.
  asked=$(grep -c "No direct scanout candidate: window-actor has no" "$TEST_OUT/shell.log" || true)
  picked=$(grep -cE "No direct scanout candidate: (using software cursor|no KMS CRTC)" "$TEST_OUT/shell.log" || true)
  [ "$asked" -gt 0 ] && [ "$picked" -eq 0 ] && result="ok  " || result=FAIL
  echo "$result the wallpaper is never sent straight to the display ($picked of $((asked + picked)) frames)" >> "$TEST_OUT/results.txt"
fi
cat "$TEST_OUT/results.txt"
grep -nE "JS ERROR|panicked|live-wallpaper.*(CRITICAL|WARNING)|live-wallpaper@local/.*:[0-9]+:" "$TEST_OUT/shell.log" || echo "no errors logged"
! grep -q '^FAIL' "$TEST_OUT/results.txt"
