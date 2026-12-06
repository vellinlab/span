#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} != desktop ]]; then
    install_packages=(dnf -y --setopt=minrate=64k --setopt=max_parallel_downloads=6 install)
    "${install_packages[@]}" epel-release rpm-build
    rpmbuild -bb --define '_topdir /tmp/span-preview-rpmbuild' \
        --define 'preview_runtime /artifacts/linux' --define 'dist .el8' \
        --define '_binary_payload w6.gzdio' prototype/test/span-web-preview.spec
    "${install_packages[@]}" /artifacts/span-0.1.0-1.el8.x86_64.rpm /tmp/span-preview-rpmbuild/RPMS/x86_64/span-web-preview-*.rpm \
        curl git nss alsa-lib cups-libs mesa-libgbm libXScrnSaver libXtst libxkbcommon \
        python39 python39-pip python3-pyatspi xorg-x11-server-Xvfb xdotool \
        dbus-daemon openbox openssh-server openssl google-noto-sans-cjk-ttc-fonts ImageMagick
    python3.9 -m pip install --disable-pip-version-check python-xlib==0.33
    getconf GNU_LIBC_VERSION
    test "$(getconf GNU_LIBC_VERSION)" = 'glibc 2.28'
    missing="$(ldd /artifacts/linux/span-preview | awk '/not found/')"
    if [[ -n "$missing" ]]; then printf '%s\n' "$missing"; exit 1; fi
    exec dbus-run-session -- bash "$0" desktop
fi

fixture="$(mktemp -d)"
trap 'jobs -p | xargs -r kill; rm -rf -- "$fixture"' EXIT
Xvfb -displayfd 3 -screen 0 1440x960x24 -nolisten tcp 3>"$fixture/display" &
display_pid=$!
for _ in {1..50}; do [[ -s "$fixture/display" ]] && break; sleep 0.1; done
export DISPLAY=":$(cat "$fixture/display")"
openbox --sm-disable >"$fixture/wm.log" 2>&1 &
for _ in {1..50}; do wmctrl_state="$(xdotool getwindowfocus 2>/dev/null || true)"; [[ -n "$wmctrl_state" ]] && break; sleep 0.1; done

test "$(stat -c '%U:%G:%a' /usr/libexec/span-web-preview/chrome-sandbox)" = root:root:4755
test_password="$(openssl rand -hex 32)"
useradd --create-home --password "$(openssl passwd -6 "$test_password")" span-preview-ci
unset test_password
installed_result=0
if runuser -u span-preview-ci -- env -u SPAN_TEST_SSH_ALIAS SPAN_TEST_SANDBOX=1 \
    dbus-run-session -- /artifacts/node prototype/test/smoke.mjs /usr/bin/span-web-preview; then
    cp /tmp/span-preview-rpmbuild/RPMS/x86_64/span-web-preview-*.rpm /artifacts/
else
    installed_result=$?
    printf 'EL8 installed smoke test exited with %s. Continuing desktop measurements.\n' "$installed_result" >&2
fi

wrapped_result=0
if [[ -x /artifacts/wrapped-code-baseline/span-preview ]]; then
    wrapped_cpu=$(python3.9 -c 'import os; print(min(os.sched_getaffinity(0)))')
    SPAN_RESOURCE_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
        taskset -c "$wrapped_cpu" /artifacts/node prototype/test/wrapped-code-layout.mjs \
        /artifacts/linux/span-preview /artifacts/wrapped-code-baseline/span-preview /artifacts/el8-workbench-wrapped-code \
        > /artifacts/wrapped-code-layout.json || wrapped_result=$?
elif [[ ${SPAN_WRAPPED_CODE_ONLY:-false} == true ]]; then
    printf 'The wrapped-code baseline executable is missing.\n' >&2
    exit 1
fi
if [[ ${SPAN_WRAPPED_CODE_ONLY:-false} == true ]]; then
    if ((installed_result != 0)); then exit "$installed_result"; fi
    exit "$wrapped_result"
fi

# Collect the packaged desktop comparison before the external Agent acceptance checks.
widget_socket="$fixture/widgets.sock"
/usr/libexec/platform-python packaging/test-widget.py --serve "$widget_socket" &
for _ in {1..50}; do [[ -S "$widget_socket" ]] && break; sleep 0.1; done
benchmark_result=0
python3.9 prototype/test/benchmark.py "$widget_socket" /artifacts/benchmark.json || benchmark_result=$?

chmod 0711 "$fixture"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host-key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client-key"
install -d -m 0700 /root/.ssh
printf '[127.0.0.1]:24222 %s\n' "$(cut -d ' ' -f 1,2 "$fixture/host-key.pub")" > "$fixture/known_hosts"
cat > /root/.ssh/config <<CONFIG
Host span-ci-ssh
    HostName 127.0.0.1
    Port 24222
    User span-preview-ci
    IdentityFile $fixture/client-key
    UserKnownHostsFile $fixture/known_hosts
    IdentitiesOnly yes
    StrictHostKeyChecking yes
CONFIG
cat > "$fixture/remote-shell" <<'SCRIPT'
#!/bin/bash
if [[ -n ${SSH_ORIGINAL_COMMAND:-} ]]; then
    if [[ $SSH_ORIGINAL_COMMAND == *" span-pi-teams "* && -d "$HOME/.span-pi-test-tmp/bin" ]]; then
        export PATH="$HOME/.span-pi-test-tmp/bin:$PATH"
    fi
    exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"
fi
printf 'span_ssh_connected\n'
exec /bin/bash --noprofile --norc -i
SCRIPT
chmod +x "$fixture/remote-shell"
cat > "$fixture/sshd_config" <<CONFIG
ListenAddress 127.0.0.1:24222
HostKey $fixture/host-key
AuthorizedKeysFile $fixture/client-key.pub
StrictModes no
PermitRootLogin no
AllowUsers span-preview-ci
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
ForceCommand $fixture/remote-shell
CONFIG
install -d -m 0755 /run/sshd
/usr/sbin/sshd -D -e -f "$fixture/sshd_config" &
for _ in {1..30}; do
    if ssh -n -o BatchMode=yes span-ci-ssh 2>/dev/null | grep -q span_ssh_connected; then break; fi
    sleep 0.2
done

export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 SPAN_TEST_SSH_ALIAS=span-ci-ssh
# Capture the Agent suite status without interrupting the independent desktop scenarios.
set +e
(
    set -e
    for backend in opencode kilo; do
        bash prototype/test/install-acp.sh "$backend" linux "/artifacts/$backend-test"
        /artifacts/node prototype/test/real-acp.mjs "$backend" /artifacts/linux/span-preview \
            "/artifacts/$backend-test/$backend" "/artifacts/el8-$backend.png"
        /artifacts/node prototype/test/real-acp.mjs "$backend" /artifacts/linux/span-preview \
            "/artifacts/$backend-test/$backend" "/artifacts/el8-$backend-ssh.png" "$SPAN_TEST_SSH_ALIAS"
    done
    bash prototype/test/install-acp.sh claude-agent-acp linux /artifacts/claude-test
    /artifacts/node prototype/test/real-claude.mjs /artifacts/linux/span-preview \
        /artifacts/claude-test/claude-agent-acp /artifacts/el8-claude.png
    /artifacts/node prototype/test/real-claude.mjs /artifacts/linux/span-preview \
        /artifacts/claude-test/claude-agent-acp /artifacts/el8-claude-ssh.png "$SPAN_TEST_SSH_ALIAS"
)
acp_result=$?
set -e
if ((acp_result != 0)); then
    printf 'EL8 ACP acceptance exited with %s. Continuing desktop measurements.\n' "$acp_result" >&2
fi
# Large JSON reports go straight to the artifact files to avoid Docker log backpressure.
pressure_cpu="$(python3.9 -c 'import os; print(min(os.sched_getaffinity(0)))')"
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/startup-loading.mjs \
    /artifacts/linux/span-preview /artifacts/startup-loading-baseline/span-preview /artifacts/el8-workbench-startup.png \
    > /artifacts/startup-loading.json
taskset -c "$pressure_cpu" /artifacts/node prototype/test/terminal-pressure.mjs /artifacts/linux/resources/app/bin/span-workbench-core \
    /artifacts/span-workbench-pty-baseline > /artifacts/terminal-pressure.json
resource_result=0
SPAN_RESOURCE_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
SPAN_TERMINAL_REFLOW_COMPARISON=/artifacts/terminal-stable-rows-baseline/span-preview \
SPAN_TERMINAL_REFLOW_COMMIT="$(cat /artifacts/terminal-stable-rows-baseline-commit.txt)" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/resource-isolation.mjs \
    /artifacts/linux/span-preview /artifacts/resource-isolation.json \
    /artifacts/terminal-baseline/span-preview "$(cat /artifacts/terminal-baseline-commit.txt)" \
    /artifacts/terminal-cover-baseline/span-preview "$(cat /artifacts/terminal-cover-baseline-commit.txt)" \
    /artifacts/terminal-window-baseline/span-preview "$(cat /artifacts/terminal-window-baseline-commit.txt)" \
    /artifacts/terminal-collapse-baseline/span-preview "$(cat /artifacts/terminal-collapse-baseline-commit.txt)" \
    /artifacts/markdown-scroll-baseline/span-preview "$(cat /artifacts/markdown-scroll-baseline-commit.txt)" \
    /artifacts/terminal-reflow-baseline/span-preview "$(cat /artifacts/terminal-reflow-baseline-commit.txt)" || resource_result=$?
result=0
/artifacts/node prototype/test/smoke.mjs /artifacts/linux/span-preview /artifacts/el8-workbench.png || result=$?
/artifacts/node prototype/test/catalog.mjs /artifacts/linux/span-preview /artifacts/el8-catalog.png
SPAN_TEST_SSH_ALIAS= /artifacts/node prototype/test/smoke.mjs /artifacts/linux/span-preview /artifacts/el8-workbench-local.png webgl || result=$?
taskset -c "$pressure_cpu" /artifacts/node prototype/test/covered-transcript.mjs \
    /artifacts/linux/span-preview /artifacts/covered-baseline/span-preview \
    /artifacts/hidden-timeline-baseline/span-preview /artifacts/el8-workbench-preview-switch > /artifacts/covered-transcript.json
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/long-reply-baseline/span-preview /artifacts/el8-long-reply > /artifacts/long-reply.json
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/following-reply-baseline/span-preview --following > /artifacts/following-reply.json
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/grouped-history-baseline/span-preview /artifacts/el8-grouped-history \
    --grouped-history > /artifacts/grouped-history.json
taskset -c "$pressure_cpu" /artifacts/node prototype/test/patch-view.mjs \
    /artifacts/linux/span-preview /artifacts/el8-workbench-patch.png /artifacts/covered-baseline/span-preview > /artifacts/patch-view.json
taskset -c "$pressure_cpu" /artifacts/node prototype/test/output-view.mjs \
    /artifacts/linux/span-preview /artifacts/el8-workbench-output.png /artifacts/output-baseline/span-preview > /artifacts/output-view.json
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/streaming-output-baseline/span-preview /artifacts/el8-streaming-tool-output \
    --tool-output > /artifacts/streaming-output.json
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/reasoning-baseline/span-preview /artifacts/el8-reasoning-stream \
    --reasoning > /artifacts/reasoning.json || result=$?
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/reasoning-details-baseline/span-preview /artifacts/el8-reasoning-details \
    --reasoning-details > /artifacts/reasoning-details.json || result=$?
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/reasoning-following-baseline/span-preview /artifacts/el8-reasoning-following \
    --reasoning-following > /artifacts/reasoning-following.json || result=$?
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/reasoning-index-baseline/span-preview /artifacts/el8-reasoning-index \
    --reasoning-index > /artifacts/reasoning-index.json || result=$?
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/reasoning-refresh-baseline/span-preview \
    --compare-reasoning-refresh > /artifacts/reasoning-refresh.json || result=$?
SPAN_INPUT_OBSERVER_CPU="$(python3.9 -c 'import os; print(max(os.sched_getaffinity(0)))')" \
taskset -c "$pressure_cpu" /artifacts/node prototype/test/long-reply.mjs \
    /artifacts/linux/span-preview /artifacts/process-history-baseline/span-preview /artifacts/el8-process-history \
    --process-history --same-process-history-layout > /artifacts/process-history.json || result=$?
if ((installed_result == 0 && result == 0 && acp_result == 0)); then
    tar -czf /artifacts/span-web-el8-x86_64.tar.gz -C /artifacts linux
fi
if ((result == 0)); then result=$resource_result; fi
if ((benchmark_result != 0)); then result=$benchmark_result; fi
if ((wrapped_result != 0)); then result=$wrapped_result; fi
SPAN_TEST_DISPLAY_PID="$display_pid" python3.9 prototype/test/benchmark.py --scroll-trace /artifacts/scroll-trace.json || result=$?
python3.9 prototype/test/benchmark.py --terminal-renderers /artifacts/terminal-renderers.json || result=$?
SPAN_TEST_DISPLAY_PID="$display_pid" python3.9 prototype/test/benchmark.py --sidebar /artifacts/sidebar-drag.json || result=$?
python3.9 prototype/test/benchmark.py --catalog /artifacts/catalog-benchmark.json || result=$?
bash prototype/test/backend.sh "$fixture" || result=$?
bash prototype/test/pi-backend.sh "$fixture" || result=$?
if ((installed_result != 0)); then exit "$installed_result"; fi
if ((acp_result != 0)); then exit "$acp_result"; fi
exit "$result"
