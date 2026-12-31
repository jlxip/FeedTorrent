#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
mkdir -p .tools app/ui/dist
temp=$(mktemp -d "$root/.tools/web.XXXXXXXX")
trap 'rm -rf "$temp"' EXIT
trap 'exit 1' HUP INT TERM
stamp() {
  cat "$temp/.inputs" && (cd "$1" && cksum *.css *.html *.js)
}
# Make can miss an edit or rename within the timestamp resolution of .ready.
if [ "${1:-}" = --incremental ]; then
  cksum dev/scripts/web.sh dev/package.json dev/package-lock.json app/ui/*.ts \
    app/ui/theme.js app/ui/app.css app/ui/index.html app/ui/tsconfig.json app/ui/vendor/* > "$temp/.inputs"
  if [ -f app/ui/dist/.ready ] && [ ! dev/node_modules/.feedtorrent-ready -nt app/ui/dist/.ready ] &&
    stamp app/ui/dist > "$temp/.ready" 2>/dev/null && cmp -s "$temp/.ready" app/ui/dist/.ready; then
    exit 0
  fi
else
  : > "$temp/.ready"
fi
node dev/node_modules/typescript/bin/tsc -p app/ui/tsconfig.json --outDir "$temp"
for file in index.html app.css theme.js; do cp "app/ui/$file" "$temp/$file"; done
for asset in basecoat-vega-1.0.2.min.css:basecoat.css lucide-0.468.0.min.js:lucide.js basecoat-runtime-1.0.2.min.js:basecoat-runtime.js basecoat-tabs-1.0.2.min.js:basecoat-tabs.js basecoat-sidebar-1.0.2.min.js:basecoat-sidebar.js basecoat-dropdown-menu-1.0.2.min.js:basecoat-dropdown-menu.js; do
  cp "app/ui/vendor/${asset%%:*}" "$temp/${asset#*:}"
done
if [ -f "$temp/.inputs" ]; then stamp "$temp" > "$temp/.ready"; fi
# Compare the emitted names exactly, even on case-insensitive filesystems.
for target in app/ui/dist/*.css app/ui/dist/*.html app/ui/dist/*.js; do
  [ -f "$target" ] || continue
  for file in "$temp"/*; do
    if [ "${file##*/}" = "${target##*/}" ]; then continue 2; fi
  done
  rm "$target"
done
for file in "$temp"/*; do
  target="app/ui/dist/${file##*/}"
  if ! cmp -s "$file" "$target"; then cp "$file" "$target"; fi
done
mv "$temp/.ready" app/ui/dist/.ready
