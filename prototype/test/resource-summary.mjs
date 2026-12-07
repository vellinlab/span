import { readFile } from 'node:fs/promises';

const [platform, path] = process.argv.slice(2);
const report = JSON.parse(await readFile(path, 'utf8'));
const mib = kib => (kib / 1024).toFixed(1);
const el8RoleColumns = ['Main', 'Renderer', 'GPU', 'Network', 'Zygote', 'Remaining'].map(role => `${role} (MiB)`);

function printTable(columns, rows) {
  for (const cells of [columns, columns.map(() => '---'), ...rows]) {
    console.log(`| ${cells.join(' | ')} |`);
  }
  console.log();
}

function memoryByRole(total, roles) {
  const known = [roles.main ?? 0, roles.renderer ?? 0, (roles.GPU ?? 0) + (roles['gpu-process'] ?? 0),
    roles['network.mojom.NetworkService'] ?? 0, roles.zygote ?? 0];
  return [...known, total - known.reduce((sum, value) => sum + value, 0)];
}

function printEl8RssRoles(trials) {
  const rows = trials.flatMap(([label, tree], index) => {
    const { samples, rss_p95_sample: p95 } = tree;
    if (!p95) return [];
    const tail = memoryByRole(p95.rss_kib, p95.rss_by_role_kib);
    if (!samples?.length) return [[index + 1, label, 'P95', ...tail.map(mib)]];
    const sorted = [...samples].sort((first, second) => first.rss_kib - second.rss_kib);
    const lower = sorted[Math.floor((sorted.length - 1) / 2)];
    const upper = sorted[Math.floor(sorted.length / 2)];
    const lowRoles = memoryByRole(lower.rss_kib, lower.rss_by_role_kib);
    const highRoles = memoryByRole(upper.rss_kib, upper.rss_by_role_kib);
    const middle = lowRoles.map((value, role) => (value + highRoles[role]) / 2);
    return [
      [index + 1, label, 'P50', ...middle.map(mib)],
      [index + 1, label, 'P95', ...tail.map(mib)],
      [index + 1, label, 'P95 − P50', ...tail.map((value, role) => mib(value - middle[role]))],
    ];
  });
  if (!rows.length) return;
  console.log('\n### Process contributions to the tree RSS percentiles\n');
  printTable(['Trial', 'Build or observer', 'Tree RSS rank', ...el8RoleColumns], rows);
  console.log('All role contributions come from the same whole-tree ranked samples. P50 averages the middle two samples when the count is even. The difference uses the unrounded memory counts.');
}

function printWindowsWorkingSetRoles(trials) {
  const rows = trials.flatMap(([label, tree]) => Object.entries(tree.workingSetByRoleKiB ?? {})
    .map(([rank, roles]) => [label, rank.toUpperCase(), mib(roles.main), mib(roles.renderer), mib(roles.other)]));
  if (!rows.length) return;
  console.log('\n### Process contributions to the tree working-set percentiles\n');
  printTable(['Trial', 'Tree working-set rank', 'Main (MiB)', 'Active renderer (MiB)', 'Other processes (MiB)'], rows);
  console.log('Each row uses the same whole-tree samples as the reported percentile. P50 averages both middle samples when the count is even.');
}

if (platform === 'startup') {
  const linux = report.platform === 'linux';
  const fullTree = linux || report.trials.every(trial => trial.startupTree);
  const desktop = linux ? 'EL8' : 'Windows';
  const memoryColumns = linux ? ['Tree RSS (MiB)', 'Tree PSS (MiB)', 'Tree private dirty (MiB)']
    : ['working set', 'private bytes'].map(field => `${fullTree ? 'Tree' : 'Chromium'} ${field} (MiB)`);
  console.log(`## ${desktop} empty conversation startup\n`);
  console.log(`Preview \`${report.candidateCommit}\`, renderer baseline \`${report.baselineCommit}\`. Both builds use the same packaged desktop runtime.\n`);
  printTable(['Trial', 'Build', ...(linux ? ['First on new X11 display'] : []), 'First paint (ms)', 'Ready observed (ms)',
    'Renderer CPU (ms)', ...(fullTree ? ['Tree CPU (ms)'] : []),
    'Renderer heap used (MiB)', ...memoryColumns], report.trials.map((trial, index) => {
    const tree = trial.startupTree;
    const memory = linux ? [tree.Rss, tree.Pss, tree.Private_Dirty]
      : fullTree ? [tree.workingSetKiB, tree.privateKiB]
      : ['workingSetKiB', 'privateKiB'].map(field => trial.chromiumProcesses.reduce((total, process) => total + process[field], 0));
    const treeCpu = linux ? tree.tree_cpu_ms : tree?.cpuMs;
    return [index + 1, trial.label, ...(linux ? [trial.firstOnDisplay ? 'Yes' : 'No'] : []),
      trial.firstContentfulPaintMs.toFixed(1), trial.readyObservedMs.toFixed(1), trial.rendererReady.cpuMs.toFixed(1),
      ...(fullTree ? [treeCpu.toFixed(1)] : []), mib(trial.rendererReady.usedHeapBytes / 1024),
      ...memory.map(value => Number.isFinite(value) ? mib(value) : '—')];
  }));
  console.log('Paint and readiness use the renderer navigation clock. Memory is sampled after readiness.');
  if (fullTree) console.log('Tree CPU sums the accumulated CPU time of the sampled processes.');
  if (!fullTree) console.log('This Windows report contains memory samples from Electron’s Chromium processes.');
  if (!linux) console.log('Windows working set counts shared pages in each process. Private bytes measures private committed memory.');
  if (!linux && report.trials.some(trial => Number.isFinite(trial.startupTree?.sampleFinishedAfterReadyMs))) {
    console.log('\n### Windows process-tree capture timing\n');
    printTable(['Trial', 'Build', 'Request (ms after ready)', 'Native sample starts (ms after ready)',
      'Native sample ends (ms after ready)', 'Report received (ms after ready)'], report.trials.map(({ label, startupTree: tree }, index) => [
      index + 1, label, ...['captureStartedAfterReadyMs', 'sampleStartedAfterReadyMs', 'sampleFinishedAfterReadyMs',
        'captureFinishedAfterReadyMs'].map(field => tree?.[field]?.toFixed(1) ?? '—'),
    ]));
  }
} else if (['el8', 'el8-terminal-renderers', 'el8-terminal-compositors'].includes(platform)) {
  const compositor = platform === 'el8-terminal-compositors';
  const title = compositor ? 'EL8 compositing with DOM terminal output' : platform === 'el8-terminal-renderers'
    ? 'EL8 DOM and WebGL terminal comparison' : 'EL8 scroll and resize with terminal output';
  const comparison = report.comparison ? `. ${report.comparison}` : `, compared with ${report.baseline}`;
  console.log(`## ${title}\n\n${report.runner}\n`);
  console.log(`Preview commit \`${report.candidate_commit}\`${comparison}.\n`);
  printTable(['Trial', 'Build', 'RSS P50 (MiB)', 'RSS P95 (MiB)', 'End PSS (MiB)', 'CPU (ms)',
    'CPU (% of one core)', 'RSS samples', 'Scroll paint P95 (ms)', 'Resize paint P95 (ms)'],
  report.runs.map((run, index) => {
    const active = run.resource_usage.scroll_resize_with_terminal;
    return [index + 1, run.app, mib(active.rss_kib.p50), mib(active.rss_kib.p95), mib(run.memory_kib.Pss),
      active.cpu_tree_ms.toFixed(1), active.cpu_percent_of_one_core.toFixed(2), active.sample_count,
      run.scroll.p95_ms, run.resize_visible.p95_ms];
  }));
  console.log('RSS sums per-process resident pages, counting shared pages for each process. Scroll and resize timing ends at the first observed pixel change. See the EL8 verification reports for raw samples.');
  if (compositor) {
    console.log('\n### Calibrated resize frames\n');
    printTable(['Trial', 'Launch mode', 'Reported GPU compositing', 'Exact frames', 'Exact resize P95 (ms)', 'Desktop captures',
      'Terminal markers', 'Xvfb CPU (ms)'], report.runs.map((run, index) => {
      const graphics = run.terminal_memory_kib?.open_idle?.graphics;
      return [index + 1, run.app, graphics?.featureStatus?.gpu_compositing ?? '—', `${run.resize_exact?.samples ?? 0}/24`,
        run.resize_exact?.p95_ms ?? '—', run.resize_exact_captures, `${run.resize_terminal_markers.filter(pixels => pixels > 100).length}/28`,
        run.display_cpu_ms.toFixed(1)];
    }));
    console.log(`Conversation frame hashes ${report.matching_composition_frames ? 'match' : 'differ'} across the two compositing modes.`);
  }
  const phases = report.runs.flatMap((run, index) =>
    Object.entries(run.resource_usage.scroll_resize_with_terminal.phases ?? {}).map(([name, phase]) => {
      const rss = phase.rss_kib;
      const renderer = phase.rss_p95_sample?.rss_by_role_kib.renderer;
      const growth = rss && phase.first_rss_kib !== undefined ? mib(rss.p95 - phase.first_rss_kib) : '—';
      return [index + 1, run.app, name, phase.sample_count, rss ? mib(rss.p50) : '—', rss ? mib(rss.p95) : '—',
        growth, renderer === undefined ? '—' : mib(renderer), phase.cpu_percent_of_one_core?.toFixed(2) ?? '—'];
    }));
  if (phases.length) {
    console.log('\n### Resources during scrolling and resizing\n');
    printTable(['Trial', 'Build', 'Action', 'Samples', 'Tree RSS P50 (MiB)', 'Tree RSS P95 (MiB)',
      'RSS P95 change from first sample (MiB)', 'Renderer at tree RSS P95 (MiB)', 'Tree CPU (% of one core)'], phases);
    console.log('Trial rows follow the measured action order. CPU and the tree RSS change use the first sample inside each action.');
  }
  const phaseCpu = report.runs.flatMap((run, index) =>
    Object.entries(run.resource_usage.scroll_resize_with_terminal.phases ?? {}).flatMap(([name, phase]) => {
      if (!phase.cpu_by_role_ms) return [];
      const { main = 0, renderer = 0, GPU = 0, 'gpu-process': gpuProcess = 0 } = phase.cpu_by_role_ms;
      const stable = Object.values(phase.cpu_by_role_ms).reduce((sum, value) => sum + value, 0);
      const gpu = GPU + gpuProcess;
      const remaining = stable - main - renderer - gpu;
      return [[index + 1, run.app, name, ...[main, renderer, gpu, remaining, phase.cpu_unattributed_ms,
        phase.cpu_tree_ms].map(value => value.toFixed(1))]];
    }));
  if (phaseCpu.length) {
    console.log('\n### CPU attribution during terminal output\n');
    printTable(['Trial', 'Renderer mode', 'Action', 'Main (ms)', 'Renderer (ms)', 'GPU (ms)',
      'Other observed processes (ms)', 'Unattributed CPU (ms)', 'Tree CPU (ms)'], phaseCpu);
    console.log('Role totals use exclusive CPU from processes present at both phase endpoints. The tree total also includes reaped children.');
  }
  printEl8RssRoles(report.runs.map(run => [run.app, run.resource_usage.scroll_resize_with_terminal]));
  const endContributions = report.runs.flatMap((run, index) => {
    if (!run.by_role) return [];
    const pssByRole = Object.fromEntries(Object.entries(run.by_role).map(([role, memory]) => [role, memory.Pss]));
    return [[index + 1, run.app, ...memoryByRole(run.memory_kib.Pss, pssByRole).map(mib)]];
  });
  if (endContributions.length) {
    console.log('\n### Process PSS after the scroll and resize workload\n');
    printTable(['Trial', 'Build', ...el8RoleColumns], endContributions);
    console.log('The end-of-workload snapshot apportions shared pages across processes. Its sampling time is independent of the RSS percentile.');
  }
} else if (platform === 'el8-scroll') {
  console.log(`## EL8 scrolling to calibrated desktop frames\n\n${report.runner}. ${report.comparison}.\n`);
  console.log(`Preview commit \`${process.env.GITHUB_SHA ?? 'unknown'}\`.\n`);
  printTable(['Trial', 'Wheel mode', 'Matched frames', 'Matched bursts', 'First pixel P95 (ms)',
    'Exact paint P95 (ms)', 'Desktop captures', 'App tree CPU (ms)', 'Renderer CPU (ms)',
    'Display server CPU (ms)', 'End renderer PSS (MiB)'],
  report.runs.map((run, index) => {
    const bursts = run.bursts.filter(burst => burst.correct_offset && burst.correct_pixels).length;
    return [index + 1, run.app, `${run.matched}/${run.samples.length}`, `${bursts}/${run.bursts.length}`,
      run.scroll_first_pixel.p95_ms, run.scroll_expected_pixel.p95_ms, run.captures, run.app_cpu_ms,
      run.renderer_cpu_ms, run.xvfb_cpu_ms, mib(run.renderer_pss_kib)];
  }));
  console.log('The percentiles use matched single-wheel events. A match requires the calibrated scroll offset and desktop pixels. Burst counts verify the final offset and pixels after three wheel events.');
} else if (platform === 'el8-sidebar-drag') {
  console.log(`## EL8 sidebar divider dragging\n\n${report.runner}. ${report.comparison}.\n`);
  console.log(`React resize \`${report.commits.react}\`, direct resize \`${report.commits.direct}\`.\n`);
  printTable(['Trial', 'Resize mode', 'Matched frames', 'Exact paint P95 (ms)', 'Tree RSS P50 (MiB)',
    'Tree RSS P95 (MiB)', 'Tree CPU (% of one core)', 'Renderer CPU (ms)', 'Display server CPU (ms)',
    'Desktop captures'],
  report.runs.map((run, index) => {
    const { cpu_percent_of_one_core: cpuPercent, rss_kib: rss } = run.process_tree;
    return [index + 1, run.app, `${run.paint.samples}/${run.samples.length}`, run.paint.p95_ms,
      mib(rss.p50), mib(rss.p95), cpuPercent.toFixed(2), run.renderer_cpu_ms, run.display_cpu_ms, run.captures];
  }));
  console.log('Each divider movement is timed to its calibrated desktop frame. The benchmark checks frame parity across resize modes.');
} else if (platform === 'windows') {
  console.log('## Windows scrolling with terminal output\n');
  console.log(`Preview commit \`${report.candidateCommit}\`, Windows 2025 runner, ${report.viewport.join(' × ')} viewport. ${report.comparison}.\n`);
  printTable(['Trial', 'Wheel mode', 'Working set P50 (MiB)', 'Working set P95 (MiB)', 'CPU (ms)',
    'CPU (% of one core)', 'Working set samples', 'Exact frames', 'Exact paint P95 (ms)'],
  report.trials.map((trial, index) => {
    const active = trial.resourceUsage.scrollWithTerminalOutput;
    return [index + 1, trial.mode, mib(active.workingSetKiB.p50), mib(active.workingSetKiB.p95),
      active.cpuTreeMs.toFixed(1), active.cpuPercentOfOneCore.toFixed(2), active.sampleCount,
      `${trial.matched}/${trial.samples.length}`, trial.exactPixelP95Ms];
  }));
  console.log('The working set sums observed processes, counting shared pages for each process. CPU can undercount short-lived processes. Paint timing uses matched desktop pixels. See the Windows verification reports for raw samples.');
  printWindowsWorkingSetRoles(report.trials.map((trial, index) => [index + 1, trial.resourceUsage.scrollWithTerminalOutput]));
} else if (platform === 'windows-process-history' || platform === 'el8-process-history') {
  const el8 = platform === 'el8-process-history';
  const desktop = el8 ? 'EL8' : 'Windows';
  const runner = el8 ? 'AlmaLinux 8 X11, pinned application CPU' : 'Windows 2025 runner';
  const resident = el8 ? 'RSS' : 'Working set';
  const followingObservers = report.scenario === 'following-reply-observers';
  const compareObservers = report.scenario === 'process-history-observers' || followingObservers;
  const following = report.scenario === 'following-reply' || followingObservers;
  const scene = following ? 'typing while following a long reply' : 'typing while a long conversation receives tool updates';
  const preview = report.candidateCommit ?? process.env.GITHUB_SHA;
  const baseline = report.baselineCommit ?? (following ? process.env.FOLLOWING_REPLY_BASELINE : process.env.PROCESS_HISTORY_BASELINE);
  console.log(`## ${desktop} ${scene}${compareObservers ? ' with paired observers' : ''}\n`);
  if (compareObservers) {
    console.log(`${runner}. ${preview ? `Each trial uses preview \`${preview}\`.` : 'Each trial uses the same preview.'}\n`);
  } else {
    console.log(`${runner}. Preview ${preview ? `\`${preview}\`` : 'revision unavailable'}, baseline ${baseline ? `\`${baseline}\`` : 'revision unavailable'}.\n`);
  }
  printTable(['Trial', compareObservers ? 'Observer' : 'Build', `${resident} P50 (MiB)`, `${resident} P95 (MiB)`, 'Tree CPU (ms)',
    'CPU (% of one core)', `${resident} samples`, 'Desktop captures', 'Electron frame P95 (ms)', 'Desktop paint P95 (ms)'],
  report.trials.map(({ label, processTree, typing }, index) => {
    const { p50, p95 } = el8 ? processTree.rss_kib : processTree.workingSetKiB;
    const cpuMs = el8 ? processTree.cpu_tree_ms : processTree.cpuTreeMs;
    const cpuPercent = el8 ? processTree.cpu_percent_of_one_core : processTree.cpuPercentOfOneCore;
    const samples = el8 ? processTree.sample_count : processTree.sampleCount;
    const measured = compareObservers ? typing.observation : label;
    return [index + 1, measured, mib(p50), mib(p95), cpuMs.toFixed(1), cpuPercent.toFixed(2), samples,
      typing.desktopCaptures, typing.p95Ms?.toFixed(2) ?? '—', typing.desktopP95Ms.toFixed(2)];
  }));
  console.log(`${resident} sums per-process resident pages, counting shared pages for each process.`);
  const trees = report.trials.map(({ label, processTree, typing }) =>
    [compareObservers ? typing.observation : label, processTree]);
  if (el8) printEl8RssRoles(trees);
  else printWindowsWorkingSetRoles(trees.map(([label, tree], index) => [`${index + 1}. ${label}`, tree]));
  const stream = following ? '160-paragraph' : '40-command';
  console.log(`${resident} and CPU are sampled over the full ${stream} stream. Each trial times 14 edits and matches the expected desktop pixels. The Electron frame observer is enabled only for trials that show an Electron frame percentile. CPU covers the Span process tree and excludes the external desktop observer and display server.`);
  if (!el8 && (following || followingObservers) && report.trials.every(({ typing }) => typing.stages?.length)) {
    console.log('\n### Slowest desktop edit in each trial\n');
    printTable(['Trial', compareObservers ? 'Observer' : 'Build', 'Edit', 'Previous input gap (ms)', 'Input event (ms)',
      'Animation callback (ms)', 'Electron pixels (ms)', 'Previous desktop capture starts (ms)',
      'Previous desktop capture ends (ms)', 'Matching desktop capture starts (ms)', 'Desktop pixels (ms)'],
    report.trials.map(({ label, typing }, index) => {
      const slowest = typing.stages.reduce((slowest, stage) => stage.desktopMs > slowest.desktopMs ? stage : slowest);
      return [index + 1, compareObservers ? typing.observation : label, typing.stages.indexOf(slowest) + 1,
        ...[slowest.inputSpacingMs, slowest.inputMs, slowest.animationFrameMs, slowest.electronMs,
          slowest.previousDesktopCaptureStartMs, slowest.previousDesktopCaptureFinishMs,
          slowest.desktopCaptureStartMs, slowest.desktopMs]
          .map(value => value?.toFixed(2) ?? '—')];
    }));
    console.log('All stage times start at input dispatch. With 14 edits, nearest-rank P95 selects the slowest edit. Electron and desktop use independent pixel observers, whose notification and capture timing can differ.');
    console.log('The first matching capture completes at the desktop pixel time. The preceding capture’s end separates time spent sampling that image from the gap before the matching capture. The actual presentation time is not directly observed.');
    if (followingObservers) console.log('Use the desktop-only trials as the resource baseline for the Electron frame subscription.');
  }
} else if (platform === 'markdown-revisit') {
  const trials = report.trials.filter(trial => trial.workload === 'revisit' && trial.processTree);
  if (!trials.length) process.exit(0);
  const linux = report.platform === 'linux';
  const resident = linux ? 'RSS' : 'Working set';
  console.log(`## ${linux ? 'EL8' : 'Windows'} revisiting long Markdown replies\n`);
  console.log(`Preview \`${report.candidateCommit}\`, renderer baseline \`${report.markdownBaselineCommit}\`, ${report.window.join(' × ')} viewport.\n`);
  printTable(['Trial', 'Build', `${resident} P50 (MiB)`, `${resident} P95 (MiB)`, 'Tree CPU (ms)', 'CPU (% of one core)',
    'Tree samples', 'History jumps', 'Response DOM P95 (ms)', 'Mounted reports (min–max)'], trials.map((trial, index) => {
    const { processTree: tree, events: { pacedHops } } = trial;
    const { p50, p95 } = linux ? tree.rss_kib : tree.workingSetKiB;
    const cpu = linux ? tree.cpu_tree_ms : tree.cpuTreeMs;
    const percent = linux ? tree.cpu_percent_of_one_core : tree.cpuPercentOfOneCore;
    const samples = linux ? tree.sample_count : tree.sampleCount;
    const latencies = pacedHops.map(hop => hop.domMs).sort((a, b) => a - b);
    const mounted = pacedHops.map(hop => hop.mountedReports);
    return [index + 1, trial.variant, mib(p50), mib(p95), cpu.toFixed(1), percent.toFixed(2), samples, pacedHops.length,
      latencies[Math.ceil(latencies.length * .95) - 1].toFixed(1), `${Math.min(...mounted)}–${Math.max(...mounted)}`];
  }));
  console.log(`Tree samples cover the paced ${trials[0].events.revisitIntervalMs} ms jumps with heap allocation sampling disabled. ${resident} sums per-process resident pages. Response timing ends when the expected history region is present in the DOM.`);
} else if (platform === 'windows-resize') {
  const scenes = [['reflow', 'Line wrapping'], ['centered', 'Fixed-width recentering']];
  const measurements = report.trials.flatMap(({ windowResize }) => scenes.map(([key, label]) => {
    const { width, finalMove } = windowResize[key];
    return { label, width, finalMove };
  }));
  const rows = measurements.map(({ label, width, finalMove }) => {
    const { length: count } = finalMove.samples;
    const captures = finalMove.samples.reduce((total, sample) => total + sample.captures, 0);
    return [label, width, count, captures, `${finalMove.beforeRelease.desktop}/${count}`, finalMove.nativeWidthMs.p95, finalMove.viewportMs.p95,
      finalMove.desktopMs.p95, finalMove.desktopMs.max];
  });
  console.log('## Windows native window resize\n');
  if (report.candidateCommit) console.log(`Preview \`${report.candidateCommit}\`.\n`);
  printTable(['Scene', 'Final viewport width (CSS px)', 'Live drags', 'Desktop captures', 'Correct frames before release', 'Native client width P95 (ms)',
    'Renderer viewport P95 (ms)', 'Exact desktop paint P95 (ms)', 'Slowest exact desktop paint (ms)'], rows);
  console.log('Full-window dragging is enabled for the measurements. Intervals start at the final mouse movement. Each drag holds the mouse for 250 ms and reaches the calibrated native client width and desktop pixels. See the Windows verification reports for individual samples.');
  const slowestDrags = measurements.flatMap(({ label, finalMove: { samples } }) => {
    const slowest = samples.reduce((worst, sample) => sample.desktopMs > worst.desktopMs ? sample : worst);
    if (!Number.isFinite(slowest.captureStartedAt)) return [];
    const { finalMoveAt, nativeWidthMs, viewportMs, previousCaptureStartedAt, previousCaptureFinishedAt,
      captureStartedAt, desktopMs } = slowest;
    const relativeTime = stamp => Number.isFinite(stamp) ? stamp - finalMoveAt : '—';
    return [[label, samples.indexOf(slowest) + 1, nativeWidthMs, viewportMs, relativeTime(previousCaptureStartedAt),
      relativeTime(previousCaptureFinishedAt), relativeTime(captureStartedAt), desktopMs]];
  });
  if (slowestDrags.length) {
    console.log('\n### Slowest exact desktop resize in each scene\n');
    printTable(['Scene', 'Drag', 'Native client width (ms)', 'Renderer viewport (ms)', 'Previous capture starts (ms)',
      'Previous capture ends (ms)', 'Matching capture starts (ms)', 'Matching capture ends (ms)'], slowestDrags);
    console.log('All times start at the final mouse movement. The interval between captures and the time spent sampling the matching frame are separate. The pixel samples do not directly observe desktop presentation time.');
  }
  const resourceMeasurements = measurements.filter(({ finalMove }) => finalMove.processTree);
  const resources = resourceMeasurements
    .map(({ label, finalMove: { processTree } }) => [
      label, mib(processTree.workingSetKiB.p50), mib(processTree.workingSetKiB.p95), processTree.cpuTreeMs.toFixed(1),
      processTree.cpuPercentOfOneCore.toFixed(2), processTree.nativeRendererCpuMs.toFixed(1), processTree.sampleCount,
    ]);
  if (resources.length) {
    console.log('\n### Windows process tree during native resize\n');
    printTable(['Scene', 'Working set P50 (MiB)', 'Working set P95 (MiB)', 'Tree CPU (ms)', 'CPU (% of one core)',
      'Renderer CPU (ms)', 'Working set samples'], resources);
    console.log('Resource samples span the repeated drags and their starting-position resets. The working set sums per-process resident pages. CPU can undercount short-lived processes.');
    printWindowsWorkingSetRoles(resourceMeasurements.map(({ label, finalMove }) => [label, finalMove.processTree]));
  }
} else {
  throw new Error(`Unknown resource report platform ${platform}`);
}
