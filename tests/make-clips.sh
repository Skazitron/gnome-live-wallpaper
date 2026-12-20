#!/usr/bin/env bash
# Makes the short test clips in the given folder, and prints its path.
set -euo pipefail
mkdir -p "$1"; cd "$1"
clip() { ffmpeg -v error -y -f lavfi -i "$@" < /dev/null; }
clip "color=red:s=1280x720:r=30:d=2" -c:v libx264 -pix_fmt yuv420p a-red.mp4 &
clip "color=lime:s=640x480:r=24:d=1" -c:v libvpx-vp9 -pix_fmt yuva420p b-green.webm &
clip "testsrc2=s=1280x720:r=60:d=2" -c:v libx264 -pix_fmt yuv420p d-moving.mp4 &
clip "color=blue:s=320x200:r=10:d=1" e-blue.gif &
clip "color=red:s=800x600" -frames:v 1 f-red.png &
clip "color=blue:s=720x1280:r=30:d=2" -c:v libx265 -x265-params log-level=error -pix_fmt yuv420p10le h-blue.mkv &
clip "testsrc2=s=1280x720" -frames:v 1 reference.png &
clip "color=0x303840:s=1280x720:r=30:d=2" -c:v libx264 -pix_fmt yuv420p dark-1.mp4 &
clip "color=0x303840:s=1280x720:r=30:d=2" -c:v libx264 -pix_fmt yuv420p dark-2.mp4 &
clip "testsrc2=s=1280x720:r=10:d=2,fps=20" -c:v libvpx-vp9 -crf 4 -b:v 0 -pix_fmt yuv420p repeats.webm &
clip "sine=d=2" -c:a libopus sound.webm &
wait
pwd
