#!/usr/bin/env bash
set -euo pipefail

span_wrapped_runtime=$1
span_wrapped_target=$2
if [[ ! ${SPAN_WRAPPED_CODE_BASELINE:-} =~ ^[a-f0-9]{40}$ ]]; then
    printf 'The renderer baseline must be a full commit SHA.\n' >&2
    exit 1
fi
span_wrapped_source=$(mktemp -d "$PWD/prototype/.ci-code-layout.XXXXXX")
trap 'rm -rf -- "$span_wrapped_source"' EXIT
git fetch --no-tags --depth=1 origin "$SPAN_WRAPPED_CODE_BASELINE"
git archive "$SPAN_WRAPPED_CODE_BASELINE" prototype | tar -x -C "$span_wrapped_source"
node -e 'const fs = require("node:fs"); const assert = require("node:assert/strict");
  const locks = process.argv.slice(1).map(file => JSON.parse(fs.readFileSync(file, "utf8")));
  assert.deepEqual(...locks);' prototype/package-lock.json "$span_wrapped_source/prototype/package-lock.json"
npm --prefix "$span_wrapped_source/prototype" run build
cp -a "$span_wrapped_runtime" "$span_wrapped_target"
rm -r "$span_wrapped_target/resources/app/dist"
cp -a "$span_wrapped_source/prototype/dist" "$span_wrapped_target/resources/app/"
if diff -qr "$span_wrapped_runtime/resources/app/dist" "$span_wrapped_target/resources/app/dist" > /dev/null; then
    printf 'The packaged reference and candidate renderer files are byte-identical.\n'
fi
