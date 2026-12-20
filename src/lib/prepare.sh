#!/bin/sh
# Makes a copy of a video that looks the same but takes less power and memory to play.
# Usage: prepare.sh VIDEO COPY WIDTH HEIGHT FPS
# The copy has no repeated frames, isn't larger than needed to fill WIDTH x HEIGHT, and
# has at most FPS frames per second, unless that's 0. Exits with 3 if it wouldn't help.
video=$1 copy=$2 width=$3 height=$4 fps=$5
part="$copy.part"
NO_USE=3
MAX_SECONDS=60 # Copies of long videos would take up too much space and time.

child=
trap '[ -n "$child" ] && kill "$child"; rm -f "$part"; exit 1' TERM
run() { "$@" & child=$!; wait "$child"; result=$?; child=; return $result; }

info=$(ffprobe -v error -select_streams v:0 -count_packets -of default=noprint_wrappers=1 -show_entries \
  stream=codec_name,width,height,pix_fmt,color_space,color_transfer,avg_frame_rate,nb_read_packets:format=duration "$video") || exit 1
get() { printf '%s\n' "$info" | sed -n "s/^$1=//p" | head -n 1; }
seconds=$(get duration) w=$(get width) h=$(get height) frames=$(get nb_read_packets) format=$(get pix_fmt)
[ -n "$w" ] || exit 1 # Only sound
is() { [ "$(awk "BEGIN { print ($1) ? 1 : 0 }" 2>/dev/null)" = 1 ]; }
case $seconds in ''|N/A) exit $NO_USE;; esac
is "$seconds > 0 && $seconds <= $MAX_SECONDS" || exit $NO_USE
case $(get color_transfer) in smpte2084|arib-std-b67) exit $NO_USE;; esac # HDR

useful=0
# Graphics cards can't decode the others themselves.
case $(get codec_name) in h264|hevc|vp8|vp9|av1) ;; *) useful=1;; esac
filters=
if [ "$fps" -gt 0 ] && is "$(get avg_frame_rate) > $fps * 1.5"; then
  filters="fps=$fps," useful=1
fi
scale=$(awk "BEGIN { a = $width / $w; b = $height / $h; s = a > b ? a : b; print s < 0.85 ? s : 1 }")
[ "$scale" = 1 ] || useful=1
even() { awk "BEGIN { print int($1 / 2 + 0.999) * 2 }"; }
size="$(even "$w * $scale"):$(even "$h * $scale")"
# Drops a frame if no block of 8 x 8 pixels differs visibly from the last one it kept.
filters="${filters}mpdecimate=hi=256:lo=128:frac=0.002:max=0"

if [ $useful = 0 ]; then
  run ffmpeg -v error -nostdin -y -threads 2 -i "$video" -an -vf "format=yuv420p,$filters" \
    -fps_mode passthrough -f framecrc "$part" || { rm -f "$part"; exit 1; }
  kept=$(grep -vc '^#' "$part"); rm -f "$part"
  [ $((kept * 10)) -le $((frames * 9)) ] || exit $NO_USE
fi

# Videos that don't say which colours they use are taken to be what players assume.
matrix=
case $format in
  rgb*|bgr*|gbr*|pal8|argb|abgr|0rgb|0bgr) ;;
  *) case $(get color_space) in
       ''|unknown) if [ "$h" -gt 576 ]; then matrix=in_color_matrix=bt709:; else matrix=in_color_matrix=bt601:; fi;;
     esac;;
esac
# The last frame must stay on screen until the end, also when the ones that repeat it are gone.
last="setts=duration=if(eq(NEXT_PTS\,NOPTS)\,max(1\,round($seconds/TB)-PTS)\,DURATION)"
run ffmpeg -v error -nostdin -y -threads 2 -i "$video" -map 0:v:0 -map_metadata -1 \
  -vf "$filters,scale=$size:flags=bicubic:${matrix}out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" \
  -fps_mode vfr -c:v libx264 -preset slow -tune animation -crf 12 -bf 0 -refs 2 -threads 2 \
  -bsf:v "$last" -movflags +faststart -f mp4 "$part" || { rm -f "$part"; exit 1; }
mv "$part" "$copy"
