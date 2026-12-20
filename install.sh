#!/usr/bin/env bash
# Install for the current user and turn it on. Log out and back in to load new code.
set -euo pipefail
uuid=live-wallpaper@local
root=$(cd "$(dirname "$0")" && pwd)
dest="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

if ! gst-inspect-1.0 --exists waylandsink; then
  echo "Missing a package. Run: sudo apt install gstreamer1.0-plugins-bad"; exit 1
fi

build=$(mktemp -d); trap 'rm -rf "$build"' EXIT
cp -r "$root/src/." "$build/"
glib-compile-schemas --strict "$build/schemas"
rm -rf "$dest"; mkdir -p "$dest"; cp -r "$build/." "$dest/"

enabled=$(gsettings get org.gnome.shell enabled-extensions)
if [[ $enabled != *"'$uuid'"* ]]; then
  [[ $enabled == *"'"* ]] && new="${enabled%]}, '$uuid']" || new="['$uuid']"
  gsettings set org.gnome.shell enabled-extensions "$new"
fi
echo "Installed to $dest. Log out and back in to load it."
