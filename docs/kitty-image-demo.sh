#!/usr/bin/env bash
# Small demo script for rendering local PNG images using the Kitty Graphics Protocol.
#
# Usage:
#   ./kitty-image-demo.sh [image.png ...]
#
# Defaults to all *.png files in the current directory.
# Optional: COLS=60 ./kitty-image-demo.sh  (display width in terminal columns; 0 for native size)

set -euo pipefail

COLS="${COLS:-60}"

kitty_show_png() {
  local img="$1"
  local params="a=T,f=100"
  if [[ "$COLS" -gt 0 ]]; then
    params+=",c=$COLS"
  fi

  local b64
  b64=$(base64 < "$img" | tr -d '\r\n')

  local len=${#b64}
  local offset=0
  local chunk_size=4096

  while (( offset < len )); do
    local chunk="${b64:offset:chunk_size}"
    offset=$((offset + chunk_size))
    local more=$(( offset < len ? 1 : 0 ))

    if (( offset <= chunk_size )); then
      printf '\033_G%s,m=%d;%s\033\\' "$params" "$more" "$chunk"
    else
      printf '\033_Gm=%d;%s\033\\' "$more" "$chunk"
    fi
  done
  printf '\n'
}

if [[ $# -gt 0 ]]; then
  images=("$@")
else
  shopt -s nullglob
  images=(./*.png)
  shopt -u nullglob
  if [[ ${#images[@]} -eq 0 ]]; then
    echo "No .png files found in current directory." >&2
    exit 1
  fi
fi

for img in "${images[@]}"; do
  if [[ ! -f "$img" ]]; then
    echo "Skipping missing file: $img" >&2
    continue
  fi
  echo "=== $img ==="
  kitty_show_png "$img"
  echo
done
