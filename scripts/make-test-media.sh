#!/bin/bash
# Create the clip the tests play.
set -euo pipefail
cd "$(dirname "$0")/../tests/media"
ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x720:r=24000/1001:d=30 \
  -f lavfi -i "aevalsrc='0.4*sin(2*PI*(220+80*floor(t))*t)*lt(mod(t,1),0.6)':s=48000:d=30" \
  -vf scale=out_color_matrix=bt709:out_range=tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv \
  -c:v libx264 -preset veryfast -g 48 -pix_fmt yuv420p -c:a aac -shortest clip.mkv
# A different tone on each side
ffmpeg -v error -y -f lavfi -i "aevalsrc='0.3*sin(2*PI*440*t)|0.3*sin(2*PI*1000*t)':s=48000:d=20" -c:a flac stereo.flac
# Too large to be copied into memory (see MEMORY_LIMIT in files.js)
ffmpeg -v error -y -i clip.mkv -c:v libx264 -preset ultrafast -b:v 15M -minrate 15M -maxrate 15M -bufsize 15M -x264-params nal-hrd=cbr:force-cfr=1 -pix_fmt yuv420p -c:a flac large.mkv
