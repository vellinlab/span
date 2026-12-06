# Build each renderer from its own source checkout. Share only an identical npm dependency tree.
declare -A baseline_dependencies=()

baseline_dependency_key() {
    node - "$1" <<'NODE'
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const project = process.argv[2];
const manifest = readFileSync(join(project, 'package.json'));
const lock = readFileSync(join(project, 'package-lock.json'));
const { scripts, workspaces } = JSON.parse(manifest);
const { packages } = JSON.parse(lock);
if (existsSync(join(project, '.npmrc')) || workspaces ||
    Object.keys(scripts ?? {}).some(name => name !== 'build' && name !== 'check') ||
    !packages || Object.values(packages).some(entry => entry.link || entry.resolved?.startsWith('file:'))) {
  process.exit(1);
}
console.log(createHash('sha256').update(manifest).update('\0').update(lock).digest('hex'));
NODE
}

seed_baseline_dependencies() {
    local project=$1 key
    if key=$(baseline_dependency_key "$project"); then
        baseline_dependencies[$key]="$project/node_modules"
    fi
}

prepare_baseline_dependencies() {
    local project=$1 target=$2 key installed
    if ! key=$(baseline_dependency_key "$project"); then
        npm --prefix "$project" ci --no-audit --no-fund
        return
    fi
    installed=${baseline_dependencies[$key]:-}
    if [[ -n "$installed" ]]; then
        printf 'Reuse locked dependencies for %s\n' "$target"
        node - "$installed" "$project/node_modules" <<'NODE'
const { symlinkSync } = require('node:fs');
const { resolve } = require('node:path');
symlinkSync(resolve(process.argv[2]), process.argv[3], process.platform === 'win32' ? 'junction' : 'dir');
NODE
    else
        printf 'Install locked dependencies for %s\n' "$target"
        npm --prefix "$project" ci --prefer-offline --no-audit --no-fund
        baseline_dependencies[$key]="$project/node_modules"
    fi
}
