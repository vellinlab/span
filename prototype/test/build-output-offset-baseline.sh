#!/usr/bin/env bash
set -euo pipefail

runtime="$1"
target="$2"
source_dir=$(mktemp -d "$PWD/prototype/.ci-output-offsets.XXXXXX")
trap 'rm -rf -- "$source_dir"' EXIT
git fetch --no-tags --depth=1 origin "$OUTPUT_OFFSET_BASELINE"
git archive HEAD prototype | tar -x -C "$source_dir"
for module in text-pages.js text-reader.jsx; do
    git show "$OUTPUT_OFFSET_BASELINE:prototype/ui/$module" > "$source_dir/prototype/ui/$module"
done
npm --prefix "$source_dir/prototype" run build
if [[ "$RUNNER_OS" == Windows ]]; then
    cp -R "$runtime" "$target"
else
    cp -al "$runtime" "$target"
fi
rm -r "$target/resources/app/dist"
cp -R "$source_dir/prototype/dist" "$target/resources/app/"
