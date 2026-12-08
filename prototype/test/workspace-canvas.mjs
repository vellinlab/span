import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { strToU8, zipSync } from 'fflate';
import { samplePng } from './clipboard-image.mjs';
import { verifyPreviewComposerIsolation } from './desktop-resources.mjs';
import { captureWindowDesktop, dragWindowEdge } from './window-edge.mjs';

const packageRels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const documentRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const types = 'http://schemas.openxmlformats.org/package/2006/content-types';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function officeFile(document, parts) {
  const file = {
    '[Content_Types].xml': `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageRels}"><Relationship Id="rId1" Type="${documentRels}/officeDocument"
      Target="${document}"/></Relationships>`,
    ...parts,
  };
  return zipSync(Object.fromEntries(Object.entries(file).map(([name, contents]) =>
    [name, typeof contents === 'string' ? strToU8(contents) : contents])));
}

function testPdf() {
  const stream = color => {
    const code = [
      '1 1 1 rg 0 0 240 640 re f',
      `${color} rg 0 568 240 72 re f`,
      '1 1 1 rg BT /F1 16 Tf 20 602 Td (Workspace Review) Tj ET',
      '0.2 0.2 0.2 rg BT /F1 10 Tf 20 542 Td (Package verification) Tj ET',
      ...Array.from({ length: 12 }, (_, index) => {
        const y = 508 - index * 38;
        return `0.92 0.93 0.92 rg 20 ${y} 200 1 re f 0.2 0.2 0.2 rg BT /F1 8 Tf 20 ${y + 12} Td (Check ${index + 1}) Tj ET`;
      }),
    ].join('\n') + '\n';
    return `<< /Length ${code.length} >>\nstream\n${code}endstream`;
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 640] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 640] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    stream('0.8 0.1 0.2'), stream('0.1 0.8 0.2'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n ';
  });
  const xref = file.length;
  const count = objects.length + 1;
  return file + `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join('\n')}\ntrailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

async function verifyCancelledPreviewRead(app, page, request, file, length) {
  await app.evaluate(async (_electron, { file, length }) => {
    const handle = await process.getBuiltinModule('node:fs/promises').open(file, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const original = prototype.read;
    let signalRead;
    let release;
    let active;
    const firstRead = new Promise(resolve => { signalRead = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const probe = { firstRead, release, readCalls: 0, restore() { prototype.read = original; release(); } };
    globalThis.spanPreviewReadProbe = probe;
    prototype.read = async function (...args) {
      if (args[0]?.byteLength === length + 1 && !active) {
        active = this;
        signalRead(args[2]);
        await gate;
      }
      if (this === active) probe.readCalls++;
      return original.apply(this, args);
    };
  }, { file, length });
  const previewScope = 1234;
  const cancelled = page.evaluate(params => window.span.request('files.preview', params), { ...request, bytes: true, previewScope });
  cancelled.catch(() => {});
  try {
    const chunk = await app.evaluate(() => Promise.race([globalThis.spanPreviewReadProbe.firstRead,
      new Promise(resolve => setTimeout(resolve, 5000).unref())]));
    assert.ok(chunk > 0 && chunk < length, 'The preview reads a bounded chunk.');
    await page.evaluate(async ({ cwd, previewScope }) => {
      window.span.cancelFilePreview(previewScope);
      await window.span.request('files.list', { cwd, path: '' });
    }, { cwd: request.cwd, previewScope });
    await app.evaluate(() => globalThis.spanPreviewReadProbe.release());
    assert.equal(await cancelled, undefined, 'An abandoned preview sends no file payload.');
    assert.equal(await app.evaluate(() => globalThis.spanPreviewReadProbe.readCalls), 1);
  } finally {
    await app.evaluate(() => {
      globalThis.spanPreviewReadProbe.restore();
      delete globalThis.spanPreviewReadProbe;
    });
    await cancelled.catch(() => {});
  }
}

async function verifyBinaryPreviewTransfer(app, page, workspace) {
  const name = 'preview-transfer.pdf';
  const file = join(workspace, name);
  const source = Buffer.alloc(8 * 1024 * 1024, 0xa5);
  source.write(testPdf());
  const expected = createHash('sha256').update(source).digest('hex');
  const request = { cwd: workspace, path: name };
  await writeFile(file, source);
  try {
    // Both formats use this installed app and the same file. Reverse the order for the second pair.
    const samples = [];
    for (const bytes of [false, true, true, false]) {
      const result = await page.evaluate(async ({ request, bytes }) => {
        const start = performance.now();
        const { kind, data } = await window.span.request('files.preview', { ...request, bytes });
        const wireType = typeof data === 'string' ? 'base64' : data.constructor.name;
        const buffer = typeof data === 'string' ? Uint8Array.fromBase64(data) : data;
        const elapsedMs = performance.now() - start;
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
        return { kind, wireType, length: buffer.byteLength, digest: hash.toHex(), elapsedMs };
      }, { request, bytes });
      assert.equal(result.kind, 'pdf');
      assert.equal(result.wireType, bytes ? 'Uint8Array' : 'base64');
      assert.equal(result.length, source.length);
      assert.equal(result.digest, expected);
      samples.push({ format: result.wireType, elapsedMs: result.elapsedMs });
    }
    console.log(`Workspace preview transfer of 8 MiB: ${JSON.stringify(samples)}`);
    await verifyCancelledPreviewRead(app, page, request, file, source.length);
    console.log('Verified a cancelled workspace preview stops after the in-flight read and returns no file bytes.');
    await truncate(file, 12 * 1024 * 1024 + 1);
    await assert.rejects(page.evaluate(request => window.span.request('files.preview', { ...request, bytes: true }), request), /12 MiB/);
  } finally {
    await rm(file);
  }
}

async function verifyCanvasDraftIsolation(page, editor, rename) {
  const session = await page.context().newCDPSession(page);
  const collect = async () => (await session.send('Profiler.takePreciseCoverage')).result;
  await session.send('Debugger.enable');
  await session.send('Profiler.enable');
  await session.send('Profiler.startPreciseCoverage', { callCount: true });
  try {
    await rename();
    const bundle = (await collect()).find(script => /\/assets\/index-[^/]+\.js$/.test(script.url));
    assert.ok(bundle, 'Changing the Canvas name executes the packaged workbench.');
    const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: bundle.scriptId });
    const layout = /className:\s*["']workspace-area["']/.exec(scriptSource);
    assert.ok(layout, 'Locate the workbench layout in the packaged bundle.');
    const [render] = bundle.functions.map(fn => fn.ranges[0])
      .filter(range => range.count > 0 && range.startOffset <= layout.index && range.endOffset > layout.index)
      .sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset));
    assert.ok(render, 'Renaming the Canvas renders the workbench layout.');

    const draft = await editor.inputValue();
    await editor.press('Control+End');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await collect();
    const suffix = ' Canvas typing';
    await editor.pressSequentially(suffix);
    assert.equal(await editor.inputValue(), draft + suffix);
    const edits = (await collect()).find(script => script.scriptId === bundle.scriptId);
    const calls = edits?.functions.find(fn => fn.ranges[0].startOffset === render.startOffset)?.ranges[0].count ?? 0;
    assert.equal(calls, 0, 'Typing in an already dirty Canvas does not rerender the workbench layout.');
    await editor.fill(draft);
    console.log(`Verified ${suffix.length} Canvas input events with ${calls} workbench renders.`);
  } finally {
    await session.send('Profiler.stopPreciseCoverage');
    await session.detach();
  }
}

async function verifyComposerIsolation(page, currentFile, otherFile, editor, mode) {
  const session = await page.context().newCDPSession(page);
  const collect = async () => (await session.send('Profiler.takePreciseCoverage')).result;
  await session.send('Debugger.enable');
  await session.send('Profiler.enable');
  await session.send('Profiler.startPreciseCoverage', { callCount: true });
  try {
    await otherFile.focus();
    await currentFile.focus();
    await mode.getByRole('button', { name: '预览', exact: true }).click();
    await mode.getByRole('button', { name: '编辑', exact: true }).click();
    const canvasDraft = await editor.inputValue();
    const bundle = (await collect()).find(script => /\/assets\/index-[^/]+\.js$/.test(script.url));
    assert.ok(bundle, 'Moving file focus and changing Canvas mode execute the packaged workbench.');
    const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: bundle.scriptId });
    const renderOffset = (marker, name) => {
      const match = marker.exec(scriptSource);
      assert.ok(match, `Locate ${name} in the packaged workbench.`);
      const [render] = bundle.functions.map(fn => fn.ranges[0])
        .filter(range => range.count > 0 && range.startOffset <= match.index && range.endOffset > match.index)
        .sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset));
      assert.ok(render, `The setup renders ${name}.`);
      return render.startOffset;
    };
    const fileList = renderOffset(/className:\s*["']side-list file-list["']/, 'the file list');
    const canvas = renderOffset(/className:\s*["']canvas-editor["']/, 'the Canvas editor');

    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    const draft = await composer.inputValue();
    await composer.press('Control+End');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await collect();
    const suffix = ' workspace review';
    await composer.pressSequentially(suffix);
    assert.equal(await composer.inputValue(), draft + suffix);
    assert.equal(await editor.inputValue(), canvasDraft);
    assert.equal(await currentFile.getAttribute('aria-current'), 'true');
    const edits = (await collect()).find(script => script.scriptId === bundle.scriptId);
    assert.ok(edits, 'Record packaged workbench calls from the composer input.');
    const count = offset => edits.functions.find(fn => fn.ranges[0].startOffset === offset)?.ranges[0].count ?? 0;
    assert.equal(count(fileList), 0, 'Typing beside an open Canvas keeps the file list unchanged.');
    assert.equal(count(canvas), 0, 'Typing beside an open Canvas keeps the editor unchanged.');
    await composer.fill(draft);
    await editor.focus();
    console.log(`Verified ${suffix.length} composer input events with no file list or Canvas editor renders.`);
  } finally {
    await session.send('Profiler.stopPreciseCoverage');
    await session.detach();
  }
}

async function verifyWrappedCodeReuse(page, show, resume) {
  const session = await page.context().newCDPSession(page);
  const collect = async () => (await session.send('Profiler.takePreciseCoverage')).result;
  await session.send('Debugger.enable');
  await session.send('Profiler.enable');
  await session.send('Profiler.startPreciseCoverage', { callCount: true });
  try {
    await show();
    let layoutScript;
    let renderLine;
    for (const script of await collect()) {
      if (!/\/assets\/(?:index|code-layout|code-file)-[^/]+\.js$/.test(script.url)) continue;
      const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: script.scriptId });
      const line = /className:\s*["']code-line["']/.exec(scriptSource);
      if (!line) continue;
      renderLine = script.functions.map(fn => fn.ranges[0])
        .find(range => range.count >= 240 && range.startOffset <= line.index && range.endOffset > line.index);
      if (renderLine) {
        layoutScript = script;
        break;
      }
    }
    assert.ok(renderLine, 'The initial render builds the wrapped source lines.');

    await resume();
    const resumed = (await collect()).find(script => script.scriptId === layoutScript.scriptId);
    const calls = resumed?.functions.find(fn => fn.ranges[0].startOffset === renderLine.startOffset)?.ranges[0].count ?? 0;
    assert.equal(calls, 0, 'Parking and restoring the Canvas keeps the existing wrapped layout.');
    console.log(`Verified Canvas park and restore reuse ${renderLine.count} wrapped lines.`);
  } finally {
    await session.send('Profiler.stopPreciseCoverage');
    await session.detach();
  }
}

async function verifyReaderScrollMeasurement(reader) {
  const samples = await reader.evaluate(async element => {
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await nextFrame();
    await nextFrame();
    const start = element.scrollTop;
    const original = element.getBoundingClientRect;
    let measured = 0;
    element.getBoundingClientRect = function () {
      measured++;
      return original.call(this);
    };
    try {
      const samples = [];
      for (const offset of [140, 280, 100, 460, 250, 0]) {
        measured = 0;
        element.scrollTop = start + offset;
        await nextFrame();
        await nextFrame();
        samples.push({ offset, actual: element.scrollTop - start, measured });
      }
      return samples;
    } finally {
      delete element.getBoundingClientRect;
    }
  });
  for (const { offset, actual, measured } of samples) {
    assert.ok(Math.abs(actual - offset) <= 1, 'The reader reaches the requested scroll position.');
    assert.equal(measured, 1, 'The reader shares one viewport measurement per scroll.');
  }
  console.log(`Preview scroll reading measurements: ${JSON.stringify(samples)}`);
}

export async function verifyWorkspaceCanvas(app, page, sidebar, preview, workspace, screenshot) {
  await verifyBinaryPreviewTransfer(app, page, workspace);
  const sidebarTools = sidebar.getByRole('navigation', { name: '工作台面板' });
  const captureZoomed = async suffix => {
    if (!screenshot) return;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const png = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'));
    await writeFile(screenshot.replace(/\.png$/, suffix + '.png'), Buffer.from(png, 'base64'));
  };
  const script = [
    'const value = 7;', '',
    '// Review this file beside the conversation. The long comment exercises reading and horizontal scrolling in a narrower preview.',
    'console.log(value);', '',
  ].join('\n');
  const longCode = [
    'const workspace = {',
    '  target: "Windows and EL8",',
    '\t  notes: "Compare the file preview, the session layout, and the terminal output at both window scales.",',
    '};',
    '',
    '/* Keep multiline comments readable:',
    '   Each source line has one number, even when some of its text continues on another visual line.',
    '*/',
    '',
    '                    // A deeply nested source line still needs room for the rest of its text when the preview pane is narrow.',
    ...Array.from({ length: 70 }, (_, index) => `const result${index + 1} = verify(workspace);`),
    '',
  ].join('\n');
  const wordParagraph = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const wordRow = (cells, header = false) => `<w:tr>
    ${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}
    ${cells.map(value => {
      const paragraphs = Array.isArray(value) ? value : [value];
      return `<w:tc>${paragraphs.map(wordParagraph).join('')}</w:tc>`;
    }).join('')}
  </w:tr>`;
  const wordBookmark = '第八段交付检查';
  const wordReading = Array.from({ length: 15 }, (_, index) =>
    wordParagraph(index === 7 ? wordBookmark :
      `第 ${index + 1} 段。请核对工作区文件和安装输出，记录有效的验证步骤、完整结果和当前阅读位置，再与上一版交付情况对照。`.repeat(3))).join('');
  const wordFile = officeFile('word/document.xml', {
    '[Content_Types].xml': `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="png" ContentType="image/png"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`,
    'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${documentRels}"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>画布文档验收</w:t></w:r></w:p>
      <w:p><w:hyperlink r:id="external"><w:r><w:t>外部链接</w:t></w:r></w:hyperlink></w:p>
      <w:tbl>${wordRow(['Word 表格', '发布验收'])}</w:tbl>
      <w:p><w:r><w:t>安装验收记录</w:t></w:r></w:p>
      <w:tbl>
        ${wordRow(['目标平台', '检查场景', '安装结果', '耗时', '记录位置'], true)}
        ${wordRow(['Windows', ['解压启动', '检查首屏'], '通过', '24 秒', 'Windows 安装日志'])}
        ${wordRow(['EL8', 'RPM 安装', '通过', '28 秒', 'EL8 安装日志'])}
      </w:tbl>
      <w:p><w:r><w:t>结论：两个安装包均可启动。</w:t></w:r></w:p>
      ${wordReading}
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="28575" cy="19050"/>
        <wp:docPr id="1" name="Preview" descr="交付说明插图"/>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic><pic:blipFill><a:blip r:embed="preview-image"/></pic:blipFill></pic:pic>
        </a:graphicData></a:graphic>
      </wp:inline></w:drawing></w:r></w:p>
    </w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="external" Type="${documentRels}/hyperlink" Target="https://example.com/preview" TargetMode="External"/>
      <Relationship Id="preview-image" Type="${documentRels}/image" Target="media/preview.png"/>
    </Relationships>`,
    'word/media/preview.png': samplePng,
  });
  const illustratedWordName = '带插图的验收说明.docx';
  const diagram = await page.evaluate(() => {
    const surface = document.createElement('canvas');
    surface.width = 360;
    surface.height = 520;
    const context = surface.getContext('2d');
    const pixels = context.createImageData(surface.width, surface.height);
    let seed = 917;
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      // Compressible dimensions alone do not exercise the image transfer size.
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels.data[offset] = 40 + (seed >>> 27);
      pixels.data[offset + 1] = 65 + ((seed >>> 22) & 31);
      pixels.data[offset + 2] = 56 + ((seed >>> 17) & 31);
      pixels.data[offset + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    return surface.toDataURL('image/png').split(',')[1];
  });
  const diagramBytes = Buffer.from(diagram, 'base64');
  assert.ok(diagramBytes.length > 128 * 1024);
  const illustratedWordFile = officeFile('word/document.xml', {
    '[Content_Types].xml': `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="png" ContentType="image/png"/>
    </Types>`,
    'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${documentRels}"
      xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="3429000" cy="4953000"/>
        <wp:docPr id="1" name="Instructions" descr="验收流程图"/>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic><pic:blipFill><a:blip r:embed="diagram"/></pic:blipFill></pic:pic>
        </a:graphicData></a:graphic>
      </wp:inline></w:drawing></w:r></w:p>
      ${wordReading}
    </w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="diagram" Type="${documentRels}/image" Target="media/diagram.png"/>
    </Relationships>`,
    'word/media/diagram.png': diagramBytes,
  });
  const resultRows = Array.from({ length: 53 }, (_, index) => {
    const row = index + 2;
    const cells = Array.from({ length: 18 }, (_, column) => row === 51 && column === 0
      ? '<c r="A51" t="inlineStr"><is><t>第二组行的首列带有更长的安装验收说明</t></is></c>'
      : `<c r="${String.fromCharCode(65 + column)}${row}"><v>${1000 * row + column}</v></c>`).join('');
    return `<row r="${row}">${cells}</row>`;
  }).join('');
  const sheetData = (text, rows = '') => `<worksheet xmlns="${spreadsheet}"><sheetData><row r="1">
    <c r="A1" t="inlineStr"><is><t>${text}</t></is></c><c r="B1"><v>42</v></c>
    ${rows && '<c r="R1"><v>1017</v></c>'}
    </row>${rows}</sheetData></worksheet>`;
  const resultsSheet = 'Windows 与 EL8 工作台发布验收和交付记录汇总';
  const makeWorkbook = (rows = resultRows) => officeFile('xl/workbook.xml', {
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${documentRels}"><sheets>
      <sheet name="配置" sheetId="1" r:id="rId1"/><sheet name="${resultsSheet}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRels}">
      <Relationship Id="rId1" Type="${documentRels}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${documentRels}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': sheetData('表格验收'),
    'xl/worksheets/sheet2.xml': sheetData('第二张工作表', rows),
  });
  const longCell = '交付记录'.repeat(4500);
  const smallJpegName = '普通照片.jpeg';
  const largeJpegName = '大幅竖向照片.jpeg';
  const [smallJpeg, largeJpeg] = (await page.evaluate(() => {
    const surface = document.createElement('canvas');
    const images = [[640, 480], [4096, 3072]].map(([width, height]) => {
      surface.width = width;
      surface.height = height;
      const context = surface.getContext('2d');
      context.fillStyle = '#b6d3a3';
      context.fillRect(0, 0, width / 2, height);
      context.fillStyle = '#507d9a';
      context.fillRect(width / 2, 0, width / 2, height);
      return surface.toDataURL('image/jpeg').split(',')[1];
    });
    surface.width = 0;
    return images;
  })).map(base64 => Buffer.from(base64, 'base64'));
  const rotateJpeg = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  const textWorkbook = makeWorkbook([2, 3].map(row =>
    `<row r="${row}"><c r="A${row}" t="inlineStr"><is><t>${longCell}</t></is></c></row>`).join(''));
  assert.ok(textWorkbook.byteLength < 64 * 1024, 'The long-text workbook is small on disk.');
  const sharedName = '交付清单.md';
  const deliveryFolder = '发布验收';
  const largeSourceFile = 'workspace-large-source-reading-position.js';
  const largeSource = Array.from({ length: 720 }, (_, index) =>
    `const record${index + 1} = verifyWorkspaceArtifact(workspace, ${index + 1}, 'Review the record, compare installation results and keep this source line visible when the file pane changes size.');`,
  ).join('\n');
  assert.ok(largeSource.length > 64 * 1024 && largeSource.length < 256 * 1024);
  await Promise.all(['Windows', 'EL8'].map(async platform => {
    const folder = join(workspace, deliveryFolder, platform);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, sharedName), `# ${platform} 发布清单\n\n核对当前平台的安装包。\n`);
  }));
  await Promise.all([
    writeFile(join(workspace, 'runner.js'), script.replaceAll('\n', '\r\n')),
    writeFile(join(workspace, 'release-check.js'), longCode.replaceAll('\n', '\r\n')),
    writeFile(join(workspace, largeSourceFile), largeSource),
    writeFile(join(workspace, '验收配置.toml'), '[workbench]\nready = true\n'),
    writeFile(join(workspace, '嵌入代码.html'), '<style>body { color: green; }</style>\n<script>const ready = true;</script>\n'),
    writeFile(join(workspace, '报告.pdf'), testPdf()),
    writeFile(join(workspace, '说明.docx'), wordFile),
    writeFile(join(workspace, illustratedWordName), illustratedWordFile),
    writeFile(join(workspace, '数据.xlsx'), makeWorkbook()),
    writeFile(join(workspace, '长文本数据.xlsx'), textWorkbook),
    writeFile(join(workspace, '截图.PNG'), samplePng),
    writeFile(join(workspace, smallJpegName), smallJpeg),
    writeFile(join(workspace, largeJpegName), Buffer.concat([largeJpeg.subarray(0, 2), rotateJpeg, largeJpeg.subarray(2)])),
    writeFile(join(workspace, 'workspace-history.js'), Array.from({ length: 550 }, (_, index) => {
      // Vary the line widths so even the smaller Windows desktop rewraps part of the file.
      const note = 'field'.repeat(index % 13);
      return `const operation${index + 1} = recordWorkspaceVerification(workspace, ${index + 1}, '${note}');`;
    }).join('\n')),
    writeFile(join(workspace, 'workspace-history.md'), [
      '先了解验收口径。[^验收] 保存发布记录时也采用同一口径。[^验收]',
      ...Array.from({ length: 240 }, (_, index) =>
        `## 第 ${index + 1} 条交付记录\n\n检查画布恢复预览后是否保留原来的阅读位置。请核对编译、界面布局、目标进程和安装结果，再记录本次验收的数据与可交付的安装包版本。`),
      '[^验收]: 仅统计通过完整安装验证的记录。',
    ].join('\n\n')),
  ]);
  await sidebar.getByRole('button', { name: '上一级', exact: true }).press('Enter');
  const open = name => sidebar.getByRole('button', { name, exact: true }).press('Enter');
  const grip = preview.getByRole('separator', { name: '调整预览宽度', exact: true });
  const scrollToPreviewBlock = target => target.evaluate(block => {
    const reader = block.closest('.canvas-rendered, .preview-content');
    reader.scrollTop += block.getBoundingClientRect().top - reader.getBoundingClientRect().top + 2;
  });
  assert.ok(await page.evaluate(async () => {
    const [cmap, font] = await Promise.all([
      window.span.pdfResource('cMapUrl', 'UniGB-UCS2-H.bcmap'),
      window.span.pdfResource('standardFontDataUrl', 'FoxitSymbol.pfb'),
    ]);
    return cmap.byteLength > 1024 && font.byteLength > 1024;
  }));
  const image = preview.getByRole('img', { name: '截图.PNG', exact: true });
  await verifyPreviewComposerIsolation(page, async () => {
    await open('截图.PNG');
    await preview.getByRole('combobox', { name: '图片缩放', exact: true }).selectOption('150');
  }, {
    label: 'image',
    script: /\/assets\/index-[^/]+\.js$/,
    markers: {
      'image preview': /["']img["'],\s*\{\s*ref:[^,]+,\s*alt:[^,]+,\s*style:/,
      'preview divider': /className:\s*["']preview-grip["']/,
    },
    snapshot: () => image.evaluate(node => [node.src, node.naturalWidth, node.naturalHeight,
      node.style.zoom, node.parentElement.scrollTop, node.parentElement.scrollLeft]),
  });
  const jpegReadMeter = await page.evaluateHandle(() => {
    const read = Blob.prototype.arrayBuffer;
    const sizes = [];
    Blob.prototype.arrayBuffer = function () {
      if (this.type === 'image/jpeg') sizes.push(this.size);
      return read.call(this);
    };
    return { sizes, restore() { Blob.prototype.arrayBuffer = read; } };
  });
  const jpegImage = preview.getByRole('img', { name: largeJpegName, exact: true });
  const jpegDimensions = preview.getByText('3072 × 4096 px', { exact: true });
  try {
    await open(smallJpegName);
    await preview.getByText('640 × 480 px', { exact: true }).waitFor();
    const photo = preview.getByRole('img', { name: smallJpegName, exact: true });
    assert.ok(await photo.evaluate(image => image instanceof HTMLImageElement && image.naturalWidth === 640));
    assert.deepEqual(await jpegReadMeter.evaluate(meter => meter.sizes), [],
      'The ordinary JPEG should enter the native image path without copying the Blob.');
    await open(largeJpegName);
    await jpegDimensions.waitFor();
    assert.deepEqual(await jpegReadMeter.evaluate(meter => meter.sizes), [largeJpeg.byteLength + rotateJpeg.byteLength],
      'A fitted JPEG should copy the Blob only when passing the source to the image decoder.');
  } finally {
    await jpegReadMeter.evaluate(meter => meter.restore());
    await jpegReadMeter.dispose();
  }
  const fitted = await jpegImage.elementHandle();
  const jpegRaster = await fitted.evaluate(canvas => {
    const top = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 4, 1, 1).data;
    const bottom = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height * 3 / 4, 1, 1).data;
    return { width: canvas.width, height: canvas.height, rotated: top[0] > 150 && bottom[0] < 110 };
  });
  assert.ok(jpegRaster.width < 3072 && jpegRaster.height < 4096 && jpegRaster.rotated, JSON.stringify(jpegRaster));
  const zoom = preview.getByRole('combobox', { name: '图片缩放', exact: true });
  await zoom.selectOption('100');
  await page.waitForFunction(name => {
    const image = document.querySelector('#file-preview img');
    return image?.alt === name && image.naturalWidth === 3072 && image.naturalHeight === 4096 &&
      image.parentElement.scrollTop > 500 && image.parentElement.scrollLeft > 500;
  }, largeJpegName);
  assert.equal(await fitted.evaluate(canvas => canvas.width), 0, 'Switching to original size releases the fit raster.');
  await fitted.dispose();
  await zoom.selectOption('');
  await jpegDimensions.waitFor();
  const restoredFit = preview.locator('canvas[data-preview-image]');
  await restoredFit.waitFor();
  console.log(`Large JPEG fitted raster and original-size transition: ${JSON.stringify(jpegRaster)}`);
  const firstPage = preview.locator('canvas[aria-label="PDF 第 1 页"]');
  await verifyPreviewComposerIsolation(page, async () => {
    await open('报告.pdf');
    await firstPage.waitFor();
  }, {
    label: 'PDF',
    script: /\/assets\/pdf-preview-[^/]+\.js$/,
    markers: { 'PDF preview': /className:\s*["']pdf-preview["']/ },
    snapshot: () => firstPage.evaluate(canvas => [canvas.width, canvas.height, canvas.closest('.pdf-page').scrollTop]),
  });
  const windowWidth = await page.evaluate(() => innerWidth);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  await firstPage.waitFor();
  const iconShapes = new Set();
  for (const [filename, type] of Object.entries({
    'runner.js': 'code', '截图.PNG': 'image', '报告.pdf': 'pdf', '说明.docx': 'docx', '数据.xlsx': 'xlsx',
  })) {
    const icon = sidebar.getByRole('button', { name: filename, exact: true }).locator('.file-type-icon');
    assert.equal(await icon.getAttribute('data-file-type'), type);
    assert.equal(await icon.getAttribute('aria-hidden'), 'true');
    iconShapes.add(await icon.innerHTML());
  }
  assert.equal(iconShapes.size, 5, 'The file types use distinct outlines at 125% zoom.');
  assert.equal(await preview.locator('header > .file-type-icon').getAttribute('data-file-type'), 'pdf');
  const pdfReader = preview.getByRole('region', { name: 'PDF 页面', exact: true });
  // Read from the currently displayed raster. Resizing can release an earlier canvas between Playwright calls.
  const readPdfPixel = pageNumber => pdfReader.evaluate((reader, pageNumber) => {
    const canvas = reader.querySelector(`canvas[aria-label="PDF 第 ${pageNumber} 页"]`);
    return Array.from(canvas.getContext('2d').getImageData(2, 2, 1, 1).data);
  }, pageNumber);
  const first = await readPdfPixel(1);
  assert.ok(first[0] > first[1] + 80, `Expected the first PDF page's red fill, got ${first}`);
  const fit = preview.getByRole('combobox', { name: 'PDF 页面适配', exact: true });
  const previousPage = preview.getByRole('button', { name: 'PDF 上一页', exact: true });
  const pageNumber = preview.getByRole('textbox', { name: 'PDF 页码', exact: true });
  const nextPage = preview.getByRole('button', { name: 'PDF 下一页', exact: true });
  const verifyPagerFocus = async (pager, available) => {
    const state = await pager.evaluate(button => ({
      focused: button === document.activeElement,
      outlined: button.matches(':focus-visible'),
      tabIndex: button.tabIndex,
      disabled: button.getAttribute('aria-disabled'),
    }));
    assert.deepEqual(state, { focused: true, outlined: true, tabIndex: available ? 0 : -1, disabled: String(!available) });
  };
  const readingFocus = reader => reader.evaluate(element => ({
    focused: element.matches(':focus-visible'),
    outline: getComputedStyle(element).outlineStyle,
    divider: getComputedStyle(element.previousElementSibling).boxShadow !== 'none',
  }));
  async function verifyDocumentScrollbar(reader) {
    const style = await reader.evaluate(element => {
      const bar = getComputedStyle(element, '::-webkit-scrollbar');
      return [getComputedStyle(element).scrollbarWidth, bar.width, bar.height,
        getComputedStyle(element, '::-webkit-scrollbar-button').display];
    });
    assert.deepEqual(style, ['auto', '8px', '8px', 'none'], 'Document previews share the workbench scrollbar.');
  }
  const normalReadingFocus = { focused: true, outline: 'none', divider: true };
  const pager = await nextPage.boundingBox();
  assert.equal(await fit.inputValue(), 'width');
  await pdfReader.press('PageDown');
  await page.waitForFunction(() => document.querySelector('.pdf-page')?.scrollTop > 0);
  await verifyDocumentScrollbar(pdfReader);
  assert.deepEqual(await readingFocus(pdfReader), normalReadingFocus);
  assert.deepEqual(await nextPage.boundingBox(), pager, 'The page controls stay in place while reading the PDF.');
  await captureZoomed('-pdf-width-scrolled-125');
  await pdfReader.press('Shift+Tab');
  assert.ok(await fit.evaluate(element => element.matches(':focus-visible')));
  assert.equal((await readingFocus(pdfReader)).divider, false);
  await fit.press('Tab');
  assert.deepEqual(await readingFocus(pdfReader), normalReadingFocus);
  await page.emulateMedia({ forcedColors: 'active' });
  try {
    assert.deepEqual(await readingFocus(pdfReader), { focused: true, outline: 'solid', divider: false });
    assert.equal(await pdfReader.evaluate(element => getComputedStyle(element).scrollbarWidth), 'thin');
  } finally {
    await page.emulateMedia({ forcedColors: null });
  }
  await fit.selectOption('page');
  await page.waitForFunction(() => {
    const reader = document.querySelector('.pdf-page');
    return reader.querySelector('canvas') && reader.scrollHeight - reader.clientHeight <= 1 && reader.scrollTop === 0;
  });
  await captureZoomed('-pdf-fit-page-125');
  const fittedPage = await firstPage.elementHandle();
  const [fitWidth, fitHeight] = await pdfReader.evaluate(reader => [reader.clientWidth, reader.clientHeight]);
  try {
    await preview.getByRole('button', { name: '展开预览', exact: true }).click();
    await page.waitForFunction(width => document.querySelector('.pdf-page')?.clientWidth > width + 100, fitWidth);
    // Wait beyond the preview's 100 ms resize debounce before checking the painted surface.
    await pdfReader.evaluate(() => new Promise(resolve => setTimeout(resolve, 350)));
    assert.equal(await pdfReader.evaluate(reader => reader.clientHeight), fitHeight);
    assert.ok(await firstPage.evaluate((canvas, previous) => canvas === previous, fittedPage),
      'A wider pane at the same fit-page height keeps the existing PDF canvas.');
    await preview.getByRole('button', { name: '恢复并排', exact: true }).click();
    await page.waitForFunction(width => document.querySelector('.pdf-page')?.clientWidth === width, fitWidth);
    await pdfReader.evaluate(() => new Promise(resolve => setTimeout(resolve, 350)));
    assert.ok(await firstPage.evaluate((canvas, previous) => canvas === previous, fittedPage),
      'Returning to the previous pane width still keeps the existing PDF canvas.');
  } finally {
    await fittedPage.dispose();
  }
  const display = await page.context().newCDPSession(page);
  const originalRaster = await firstPage.elementHandle();
  const originalDensity = await page.evaluate(() => devicePixelRatio);
  const originalWidth = await originalRaster.evaluate(canvas => canvas.width);
  const layoutWidth = await originalRaster.evaluate(canvas => parseFloat(canvas.style.width));
  try {
    // Change display density without changing the viewport's CSS dimensions.
    await display.send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, mobile: false, deviceScaleFactor: 2 });
    await page.waitForFunction(density => devicePixelRatio > density, originalDensity);
    await page.waitForFunction(previous => !previous.isConnected && previous.width === 0, originalRaster);
    assert.deepEqual(await pdfReader.evaluate(reader => [reader.clientWidth, reader.clientHeight]), [fitWidth, fitHeight]);
    const raster = await firstPage.evaluate(canvas => ({ width: canvas.width, layoutWidth: parseFloat(canvas.style.width) }));
    assert.equal(raster.layoutWidth, layoutWidth, 'A denser display preserves the fitted page width.');
    assert.equal(raster.width, Math.ceil(layoutWidth * 2), 'The PDF is repainted at the new display density.');
    assert.deepEqual(await readPdfPixel(1), first, 'The denser raster still shows the same PDF page.');
  } finally {
    await display.send('Emulation.clearDeviceMetricsOverride');
    await display.detach();
    await originalRaster.dispose();
  }
  await page.waitForFunction(({ width, density }) => devicePixelRatio === density &&
    document.querySelector('.pdf-paper canvas')?.width === width, { width: originalWidth, density: originalDensity });
  console.log('Verified that the PDF follows display density without changing the fitted layout.');
  await fit.selectOption('width');
  await page.waitForFunction(() => {
    const reader = document.querySelector('.pdf-page');
    return reader.scrollHeight - reader.clientHeight > 140;
  });
  const originalPdfSize = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const size = window.getContentSize();
    window.setContentSize(size[0], 600);
    return size;
  });
  // The “Package verification” baseline in the fixture is 98 units below the top of its 640-unit page.
  const pdfReadingFrame = align => pdfReader.evaluate((reader, align) => {
    const canvas = reader.querySelector('canvas');
    const bounds = canvas.getBoundingClientRect();
    const viewport = reader.getBoundingClientRect();
    const mark = bounds.top - viewport.top + bounds.height * 98 / 640;
    const style = getComputedStyle(reader);
    const inset = parseFloat(style.paddingBlockStart);
    if (align) reader.scrollTop += mark - inset;
    const top = canvas.getBoundingClientRect().top;
    return { paneWidth: reader.clientWidth, canvasWidth: bounds.width, canvasHeight: bounds.height,
      scrollTop: reader.scrollTop, scrollRange: reader.scrollHeight - reader.clientHeight, inset,
      paddingInline: parseFloat(style.paddingInlineStart),
      centeringError: Math.abs((bounds.left - viewport.left) - (viewport.right - bounds.right)),
      offset: top - viewport.top + bounds.height * 98 / 640 };
  }, align);
  async function resizePdfReader(change, suffix) {
    const previous = await firstPage.elementHandle();
    try {
      await change();
      await page.waitForFunction(canvas => !canvas.isConnected && canvas.width === 0, previous);
      await captureZoomed(`-pdf-reading-${suffix}-125`);
      return await pdfReadingFrame(false);
    } finally {
      await previous.dispose();
    }
  }
  try {
    await page.waitForFunction(() => Math.abs(innerHeight * 1.25 - 600) <= 2);
    const initial = await pdfReadingFrame(true);
    assert.ok(initial.scrollTop > 0 && Math.abs(initial.offset - initial.inset) <= 1, JSON.stringify(initial));
    await captureZoomed('-pdf-reading-before-125');
    await pdfReader.evaluate(async reader => {
      reader.scrollTop = 0;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    const narrow = await resizePdfReader(() => grip.evaluate((handle, scrollTop) => {
      // The resize must handle a scroll whose notification has not been delivered yet.
      handle.parentElement.querySelector('.pdf-page').scrollTop = scrollTop;
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    }, initial.scrollTop), 'narrow');
    const restored = await resizePdfReader(() => grip.dblclick(), 'restored');
    assert.ok(initial.canvasWidth - narrow.canvasWidth > 40 && narrow.scrollRange > initial.scrollTop,
      `Both PDF widths can scroll to the measured position: ${JSON.stringify({ initial, narrow })}`);
    assert.ok(initial.paddingInline >= 14 && narrow.paddingInline <= 8 &&
      narrow.paneWidth - narrow.canvasWidth <= 16 && narrow.centeringError <= 1.5,
      `The narrow fit keeps the page centered and uses the available width: ${JSON.stringify({ initial, narrow })}`);
    assert.equal(restored.canvasWidth, initial.canvasWidth);
    console.log(`PDF fit-width reading position at 125%: ${JSON.stringify({ initial, narrow, restored })}`);
    assert.ok(Math.abs(narrow.offset - initial.offset) <= 1 && Math.abs(restored.offset - initial.offset) <= 1,
      'Fit-width resizing retains the PDF line at the same position in the viewport.');
  } finally {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), originalPdfSize);
    await page.waitForFunction(height => Math.abs(innerHeight * 1.25 - height) <= 2, originalPdfSize[1]);
  }
  const transition = await pdfReader.evaluateHandle(reader => {
    reader.scrollTop = 120;
    const paper = reader.querySelector('.pdf-paper');
    const oldRaster = paper.firstElementChild;
    const top = reader.scrollTop;
    let pending;
    const observer = new MutationObserver(() => {
      if (reader.getAttribute('aria-busy') !== 'true') return;
      pending = { sameRaster: paper.firstElementChild === oldRaster, visible: !paper.hidden,
        scrollTop: reader.scrollTop, opacity: Number(getComputedStyle(oldRaster).opacity) };
    });
    observer.observe(reader, { attributes: true, attributeFilter: ['aria-busy'] });
    return () => {
      observer.disconnect();
      return { top, pending, oldRasterReleased: !oldRaster.isConnected && oldRaster.width === 0 };
    };
  });
  const secondPage = preview.locator('canvas[aria-label="PDF 第 2 页"]');
  try {
    await nextPage.press('Enter');
    await secondPage.waitFor();
    const { top, pending, oldRasterReleased } = await transition.evaluate(finish => finish());
    assert.ok(top > 0 && pending?.sameRaster && pending.visible && pending.scrollTop === top && pending.opacity < 1,
      `While a page renders, keep the previous page at its reading position: ${JSON.stringify({ top, pending })}`);
    assert.ok(oldRasterReleased, 'Swapping pages releases the previous canvas.');
    assert.equal(await pdfReader.evaluate(reader => reader.scrollTop), 0, 'The new page starts at its top.');
  } finally {
    await transition.dispose();
  }
  await verifyPagerFocus(nextPage, false);
  await captureZoomed('-pdf-keyboard-last-page-125');
  await page.keyboard.press('Enter');
  await verifyPagerFocus(nextPage, false);
  await page.keyboard.press('Shift+Tab');
  assert.ok(await pageNumber.evaluate(input => input === document.activeElement && input.matches(':focus-visible')));
  await page.keyboard.press('Shift+Tab');
  await verifyPagerFocus(previousPage, true);
  await page.keyboard.press('Enter');
  await firstPage.waitFor();
  await verifyPagerFocus(previousPage, false);
  await page.keyboard.press('Tab');
  assert.ok(await pageNumber.evaluate(input => input === document.activeElement && input.matches(':focus-visible')));
  await page.keyboard.press('Tab');
  await verifyPagerFocus(nextPage, true);
  await page.keyboard.press('Enter');
  await secondPage.waitFor();
  const second = await readPdfPixel(2);
  assert.ok(second[1] > second[0] + 80, `Expected the second PDF page's green fill, got ${second}`);
  await pageNumber.fill('9');
  await pageNumber.press('Enter');
  assert.equal(await pageNumber.inputValue(), '2');
  await secondPage.waitFor();
  await pageNumber.fill('1');
  await pageNumber.press('Escape');
  assert.equal(await pageNumber.inputValue(), '2');
  await secondPage.waitFor();
  await pageNumber.fill('１');
  await pageNumber.press('Enter');
  await firstPage.waitFor();
  assert.equal(await pageNumber.inputValue(), '1');
  assert.equal(await pdfReader.evaluate(reader => reader.scrollTop), 0);
  assert.ok(await pageNumber.evaluate(input => {
    const fit = input.closest('.pdf-toolbar').querySelector('select');
    const pageTop = input.getBoundingClientRect().top;
    return input === document.activeElement && Math.abs(pageTop - fit.getBoundingClientRect().top) <= 2;
  }), 'The page field remains focused in the single-row toolbar at 125% zoom.');
  await captureZoomed('-pdf-page-field-125');
  await pageNumber.fill('2');
  await pageNumber.press('Enter');
  await secondPage.waitFor();
  await page.waitForFunction(() => {
    const reader = document.querySelector('.pdf-page');
    return reader.scrollHeight - reader.clientHeight > 140;
  });
  const pinnedPdfTop = await pdfReader.evaluate(reader => {
    reader.scrollTop = 120;
    return reader.scrollTop;
  });
  const pin = preview.getByRole('button', { name: '固定预览', exact: true });
  const canvasTabs = preview.getByRole('group', { name: '右侧标签', exact: true });
  async function checkPdfRasterReleased(leave) {
    const visiblePage = await secondPage.elementHandle();
    try {
      const pixelCount = await visiblePage.evaluate(canvas => canvas.width * canvas.height);
      assert.ok(pixelCount > 0, 'The current PDF page has a populated raster.');
      await leave();
      await page.waitForFunction(canvas => !canvas.isConnected && canvas.width * canvas.height === 0, visiblePage);
      console.log(`Released a PDF raster with ${pixelCount} pixels.`);
    } finally {
      await visiblePage.dispose();
    }
  }
  await pin.click();
  const officeDebugger = await page.context().newCDPSession(page);
  const officeAssets = new Map();
  officeDebugger.on('Debugger.scriptParsed', ({ url, scriptId }) => {
    const file = url.match(/\/dist\/assets\/((?:excel|word|office)-preview-[^/]+\.js)$/)?.[1];
    if (file) officeAssets.set(file, scriptId);
  });
  await officeDebugger.send('Debugger.enable');
  assert.equal(officeAssets.size, 0, 'Office modules load only when opening an Office file.');
  await checkPdfRasterReleased(() => open('说明.docx'));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, windowWidth);
  await preview.locator('.word-preview strong').filter({ hasText: /^画布文档验收$/ }).waitFor();
  await preview.getByRole('cell', { name: 'Word 表格', exact: true }).waitFor();
  const wordImage = preview.getByRole('img', { name: '交付说明插图', exact: true });
  await wordImage.waitFor({ state: 'attached' });
  assert.deepEqual(await wordImage.evaluate(async image => {
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }), [3, 2], 'The Word preview decodes the embedded PNG.');
  const wordAssets = [...officeAssets.keys()];
  assert.ok(wordAssets.some(file => file.startsWith('word-preview-')));
  assert.ok(wordAssets.every(file => !file.startsWith('excel-preview-')),
    'Opening a Word document does not load the Excel parser.');
  assert.equal(await preview.getByRole('link').count(), 0);
  const wordPaneWidth = await preview.evaluate(element => element.offsetWidth);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const wordReader = preview.locator('.preview-content[data-kind="docx"]');
  const wordTable = wordReader.locator('.table-scroll').last();
  assert.ok(await wordTable.evaluate(scroll => {
    const prose = scroll.closest('.prose');
    const reader = prose.parentElement;
    const small = prose.querySelector('.table-scroll');
    const row = scroll.querySelector('tr');
    return reader.scrollWidth === reader.clientWidth &&
      small.clientWidth < prose.clientWidth && small.scrollWidth === small.clientWidth &&
      scroll.clientWidth === prose.clientWidth && scroll.scrollWidth > scroll.clientWidth &&
      [...row.cells].every(cell => cell.getBoundingClientRect().width >= 83);
  }), 'Wide Word tables preserve cell measure and scroll independently in a 252px pane.');
  await wordTable.getByRole('columnheader', { name: '目标平台', exact: true }).waitFor();
  const wordTableLayout = () => wordTable.evaluate(scroll => {
    const table = scroll.querySelector('table');
    const head = table.tHead.rows[0].cells[0];
    const cell = table.tBodies[0].rows[0].cells[1];
    const [first, second] = cell.querySelectorAll('p');
    const outside = scroll.previousElementSibling;
    return {
      height: table.getBoundingClientRect().height,
      gap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
      headerWeight: Number(getComputedStyle(head).fontWeight),
      bodyWeight: Number(getComputedStyle(cell).fontWeight),
      outsideMargin: getComputedStyle(outside).marginBlockEnd,
    };
  });
  const compactWordRows = await wordTableLayout();
  assert.ok(compactWordRows.headerWeight > compactWordRows.bodyWeight,
    'The heading row rendered from the Word table is visually distinct.');
  assert.ok(Math.abs(compactWordRows.gap - 4) <= 0.5, 'Separate paragraphs in a table cell keep a readable gap.');
  assert.equal(compactWordRows.outsideMargin, '12px', 'Document paragraphs retain their normal spacing.');
  await wordReader.press('Tab');
  assert.ok(await wordTable.evaluate(scroll => document.activeElement === scroll && scroll.matches(':focus-visible')));
  const wordColumns = () => wordTable.evaluate(scroll => {
    const [first, second] = scroll.querySelector('tr').cells;
    return [first, second].map(cell => cell.getBoundingClientRect().left);
  });
  const [firstColumnStart, secondColumnStart] = await wordColumns();
  for (let index = 0; index < 10; index++) await page.keyboard.press('ArrowRight');
  await page.waitForFunction(scroll => scroll.scrollLeft > 0 &&
    scroll.scrollLeft >= scroll.scrollWidth - scroll.clientWidth - 1, await wordTable.elementHandle());
  const [firstColumnEnd, secondColumnEnd] = await wordColumns();
  assert.ok(Math.abs(firstColumnEnd - firstColumnStart) <= 1 && secondColumnStart - secondColumnEnd >= 24,
    'Keyboard scrolling keeps the first Word table column visible while later columns move.');
  await captureZoomed('-word-table-scrolled-125');
  const focusOutline = await wordTable.evaluate(scroll => {
    const style = getComputedStyle(scroll);
    const offset = parseFloat(style.outlineOffset);
    const width = parseFloat(style.outlineWidth);
    const table = scroll.getBoundingClientRect();
    const reader = scroll.closest('.preview-content').getBoundingClientRect();
    return { visible: scroll.matches(':focus-visible'), style: style.outlineStyle, offset, width,
      leftGutter: table.left - reader.left, rightGutter: reader.right - table.right };
  });
  const { visible, style, offset, width, leftGutter, rightGutter } = focusOutline;
  assert.ok(visible && style === 'solid' && width > 0 && offset >= 0 && offset + width <= Math.min(leftGutter, rightGutter),
    `The keyboard focus outline surrounds the scrolled Word table: ${JSON.stringify(focusOutline)}`);
  await wordTable.evaluate(scroll => { scroll.scrollLeft = 0; scroll.blur(); });
  await captureZoomed('-word-table-125');
  if (screenshot) {
    const originalSpacing = await page.addStyleTag({ content: `
      .word-preview :is(th, td) > p { margin-block: 0 12px !important; }
    ` });
    try {
      const originalWordRows = await wordTableLayout();
      assert.ok(originalWordRows.height - compactWordRows.height >= 30);
      await captureZoomed('-word-row-spacing-before-125');
    } finally {
      await originalSpacing.evaluate(element => element.remove());
    }
    const originalTable = await page.addStyleTag({ content: `
      .word-preview .table-scroll { display: contents; }
      .word-preview .table-scroll > table { inline-size: auto; }
      .word-preview :is(th, td) { min-inline-size: 0 !important; }
    ` });
    try {
      assert.ok(await wordTable.evaluate(scroll => [...scroll.querySelector('tr').cells]
        .some(cell => cell.getBoundingClientRect().width < 60)), 'The comparison restores the old squeezed columns.');
      await captureZoomed('-word-table-before-125');
    } finally {
      await originalTable.evaluate(element => element.remove());
    }
  }
  await grip.dblclick();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(({ windowWidth, wordPaneWidth }) => innerWidth === windowWidth &&
    document.querySelector('#file-preview').offsetWidth === wordPaneWidth, { windowWidth, wordPaneWidth });
  await open('数据.xlsx');
  await preview.getByRole('cell', { name: '表格验收', exact: true }).waitFor();
  const excelAssets = [...officeAssets.keys()].filter(file => !wordAssets.includes(file));
  assert.ok(excelAssets.some(file => file.startsWith('excel-preview-')));
  const measuredAssets = await Promise.all([...officeAssets].map(async ([file, scriptId]) => ({
    file, bytes: Buffer.byteLength((await officeDebugger.send('Debugger.getScriptSource', { scriptId })).scriptSource),
  })));
  console.log(`Office preview assets first loaded for DOCX: ${JSON.stringify(measuredAssets.filter(asset => wordAssets.includes(asset.file)))}`);
  console.log(`Office preview assets added for XLSX: ${JSON.stringify(measuredAssets.filter(asset => excelAssets.includes(asset.file)))}`);
  await officeDebugger.detach();
  const sheetPicker = preview.getByRole('combobox', { name: '工作表', exact: true });
  await sheetPicker.selectOption({ label: resultsSheet });
  assert.equal(await sheetPicker.getAttribute('title'), resultsSheet);
  await preview.getByRole('cell', { name: '第二张工作表', exact: true }).waitFor();
  await preview.getByRole('cell', { name: '42', exact: true }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-excel-preview.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  const grid = preview.getByRole('region', { name: '工作表单元格', exact: true });
  await grid.press('Home');
  assert.deepEqual(await readingFocus(grid), normalReadingFocus);
  const scrollSheet = () => grid.evaluate(async element => {
    const toolbar = element.previousElementSibling;
    const head = element.querySelector('thead');
    const corner = head.querySelector('td');
    const row = element.querySelector('tbody th');
    const before = [toolbar.offsetTop, head.getBoundingClientRect().top, corner.getBoundingClientRect().left];
    element.scrollTo(220, 240);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bounds = corner.getBoundingClientRect();
    const pinned = [toolbar.offsetTop, head.getBoundingClientRect().top, bounds.left];
    return { top: element.scrollTop, left: element.scrollLeft, before, pinned,
      rowAligned: Math.abs(row.getBoundingClientRect().left - bounds.left) < 1,
      cornerVisible: document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) === corner };
  });
  const scrolled = await scrollSheet();
  assert.ok(scrolled.top > 0 && scrolled.left > 0 && scrolled.rowAligned && scrolled.cornerVisible);
  assert.deepEqual(scrolled.pinned, scrolled.before, 'Worksheet navigation and grid headers stay visible at 125% zoom.');
  await verifyDocumentScrollbar(grid);
  const toolbarLayout = () => sheetPicker.evaluate(picker => {
    const toolbar = picker.closest('.document-toolbar');
    const controls = [...toolbar.querySelectorAll('.document-pagination')];
    const box = element => element.getBoundingClientRect();
    const centerY = element => (box(element).top + box(element).bottom) / 2;
    const aligned = (first, second) => Math.abs(centerY(first) - centerY(second)) <= 1;
    return {
      pagingAligned: controls.length === 2 && aligned(...controls) && box(controls[0]).right <= box(controls[1]).left,
      singleRow: controls.every(control => aligned(picker, control)),
      twoRows: controls.every(control => box(picker).bottom <= box(control).top),
      pickerWidth: box(picker).width,
      fits: toolbar.scrollWidth === toolbar.clientWidth && [...toolbar.querySelectorAll('select, button')].every(control => {
        const { left, right, width } = box(control);
        return left >= box(toolbar).left && right <= box(toolbar).right &&
          control.contains(document.elementFromPoint(left + width / 2, centerY(control)));
      }),
    };
  });
  const wideToolbar = await toolbarLayout();
  assert.ok(wideToolbar.singleRow && wideToolbar.pagingAligned && wideToolbar.fits, JSON.stringify(wideToolbar));
  await captureZoomed('-excel-preview-scrolled-125');
  if (screenshot) {
    const previousToolbar = await page.addStyleTag({ content: `
      .excel-toolbar { flex-wrap: wrap; gap: 4px; }
      .excel-toolbar > select { flex: 0 1 auto; min-inline-size: 0; max-inline-size: 100%; text-overflow: clip; }
      .excel-pagination { display: contents; }
      .excel-pagination .document-pagination + .document-pagination { border: 0; padding-inline-start: 0; }
      .excel-pagination .document-pagination > span { font-variant-numeric: normal; white-space: normal; }
    ` });
    try { await captureZoomed('-excel-preview-scrolled-before-125'); }
    finally { await previousToolbar.evaluate(element => element.remove()); }
  }
  // Exercise the width just outside the compact layout with longer ranges and larger text.
  const densePaneShare = await preview.evaluate(element => 354 / element.parentElement.clientWidth * 100);
  const denseToolbarStyle = await page.addStyleTag({ content: `
    #file-preview { --preview-width: ${densePaneShare}% !important; }
    .excel-pagination .document-pagination > span { font-size: 0; }
    .excel-pagination .document-pagination > span::before { font-size: 15px; }
    .excel-pagination .document-pagination:first-child > span::before { content: "1901–1950 行"; }
    .excel-pagination .document-pagination:last-child > span::before { content: "ALC–ALR 列"; }
  ` });
  try {
    const denseWidth = await preview.evaluate(element => element.offsetWidth);
    assert.ok(denseWidth >= 352 && denseWidth <= 355, `Expected a pane just outside the compact layout, got ${denseWidth}`);
    const denseToolbar = await toolbarLayout();
    assert.ok(denseToolbar.twoRows && denseToolbar.pagingAligned && denseToolbar.fits,
      `Longer ranges should keep all paging controls in view together: ${JSON.stringify(denseToolbar)}`);
  } finally {
    await denseToolbarStyle.evaluate(element => element.remove());
  }
  const sheetPaneWidth = await preview.evaluate(element => element.offsetWidth);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const narrowToolbar = await toolbarLayout();
  assert.ok(narrowToolbar.twoRows && narrowToolbar.pagingAligned && narrowToolbar.fits && narrowToolbar.pickerWidth >= 190,
    `The long sheet name and both pagers should fit in two aligned rows: ${JSON.stringify(narrowToolbar)}`);
  await captureZoomed('-excel-compact-toolbar-125');
  if (screenshot) {
    const nativeScrollbar = await page.addStyleTag({ content: '.excel-scroll { scrollbar-width: thin; }' });
    try { await captureZoomed('-excel-native-scrollbar-125'); }
    finally { await nativeScrollbar.evaluate(element => element.remove()); }
  }
  const visibleNumericColumns = () => grid.evaluate(async element => {
    const rect = cell => cell.getBoundingClientRect();
    const [corner, ...headers] = element.querySelector('thead tr').cells;
    const first = headers.find(cell => cell.textContent === 'D');
    element.scrollLeft += rect(first).left - rect(corner).right;
    await new Promise(requestAnimationFrame);
    const left = rect(corner).right;
    const right = rect(element).left + element.clientWidth;
    const row = [...element.querySelector('tbody').rows].find(row => rect(row).top >= rect(corner).bottom);
    return {
      columns: headers.flatMap((header, index) => {
        const { left: start, right: end } = rect(header);
        const cell = row.cells[index + 1];
        return start >= left - 1 && end <= right + 1 && cell.matches('td[data-number]') &&
          cell.clientWidth >= cell.scrollWidth ? [header.textContent] : [];
      }),
      font: getComputedStyle(row.cells[1]).fontSize,
      rowHeight: rect(row).height,
    };
  });
  const compactColumns = await visibleNumericColumns();
  assert.deepEqual(compactColumns.columns, ['D', 'E', 'F'], 'Three complete numeric columns fit beside the pinned row number.');
  await captureZoomed('-excel-columns-compact-125');
  if (screenshot) {
    const oldColumns = await page.addStyleTag({ content: '.excel-scroll { --sheet-column-min: 76px !important; }' });
    try {
      const before = await visibleNumericColumns();
      assert.deepEqual(before, { ...compactColumns, columns: ['D', 'E'] });
      await captureZoomed('-excel-columns-before-125');
    } finally {
      await oldColumns.evaluate(element => element.remove());
    }
  }
  const previousRows = preview.getByRole('button', { name: '上一组行', exact: true });
  const nextRows = preview.getByRole('button', { name: '下一组行', exact: true });
  const previousColumns = preview.getByRole('button', { name: '上一组列', exact: true });
  const nextColumns = preview.getByRole('button', { name: '下一组列', exact: true });
  const worksheetPosition = () => grid.evaluate(element => {
    const [corner, ...headers] = element.querySelector('thead tr').cells;
    const { right, bottom } = corner.getBoundingClientRect();
    const header = headers.find(cell => cell.getBoundingClientRect().right > right + 0.5);
    const row = [...element.querySelector('tbody').rows].find(line => line.getBoundingClientRect().bottom > bottom + 0.5);
    return {
      column: header.textContent,
      inset: right - header.getBoundingClientRect().left,
      row: row.cells[0].textContent,
      left: element.scrollLeft,
      top: element.scrollTop,
    };
  });
  await grid.evaluate(element => {
    const [corner, , , , target] = element.querySelector('thead tr').cells;
    element.scrollLeft += target.getBoundingClientRect().left - corner.getBoundingClientRect().right + 9;
    element.scrollTop = 220;
  });
  const beforeRows = await worksheetPosition();
  assert.equal(beforeRows.column, 'D');
  assert.ok(beforeRows.inset >= 8 && beforeRows.top > 0, JSON.stringify(beforeRows));
  await nextRows.press('Enter');
  await grid.getByRole('rowheader', { name: '51', exact: true }).waitFor();
  const afterRows = await worksheetPosition();
  assert.equal(afterRows.row, '51');
  assert.equal(afterRows.top, 0);
  assert.equal(afterRows.column, beforeRows.column);
  assert.ok(Math.abs(afterRows.inset - beforeRows.inset) <= 1 && afterRows.left > beforeRows.left + 40,
    `Row paging keeps the same column in view even when earlier cells become wider: ${JSON.stringify({ beforeRows, afterRows })}`);
  await verifyPagerFocus(nextRows, false);
  const worksheetViewport = () => grid.evaluate(element => {
    const table = element.querySelector('table').getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return { bottomGap: bounds.bottom - table.bottom, horizontalRange: element.scrollWidth - element.clientWidth,
      verticalRange: element.scrollHeight - element.clientHeight };
  });
  const shortWorksheet = await worksheetViewport();
  assert.ok(shortWorksheet.bottomGap >= -1 && shortWorksheet.bottomGap <= 16 &&
    shortWorksheet.horizontalRange > 100 && shortWorksheet.verticalRange <= 1,
    `Keep the horizontal scrollbar below the four visible rows: ${JSON.stringify(shortWorksheet)}`);
  await captureZoomed('-excel-keyboard-last-row-125');
  if (screenshot) {
    const previousGrid = await page.addStyleTag({ content: '.excel-scroll { flex: 1 !important; }' });
    try {
      const stretched = await worksheetViewport();
      assert.ok(stretched.bottomGap > shortWorksheet.bottomGap + 100 &&
        stretched.horizontalRange === shortWorksheet.horizontalRange, JSON.stringify(stretched));
      await captureZoomed('-excel-short-grid-before-125');
      console.log(`The horizontal worksheet scrollbar moves ${Math.round(stretched.bottomGap - shortWorksheet.bottomGap)} CSS px closer to the last row.`);
    } finally {
      await previousGrid.evaluate(element => element.remove());
    }
  }
  await page.keyboard.press('Enter');
  await verifyPagerFocus(nextRows, false);
  await page.keyboard.press('Shift+Tab');
  await verifyPagerFocus(previousRows, true);
  await page.keyboard.press('Enter');
  await grid.getByRole('rowheader', { name: '1', exact: true }).waitFor();
  const restoredRows = await worksheetPosition();
  assert.equal(restoredRows.column, beforeRows.column);
  assert.ok(Math.abs(restoredRows.inset - beforeRows.inset) <= 1);
  await verifyPagerFocus(previousRows, false);
  await page.keyboard.press('Tab');
  await verifyPagerFocus(nextRows, true);
  await grid.evaluate(element => { element.scrollTop = 220; });
  const beforeColumns = await worksheetPosition();
  assert.ok(beforeColumns.top > 0);
  await nextColumns.press('Enter');
  await grid.getByRole('columnheader', { name: 'Q', exact: true }).waitFor();
  assert.deepEqual(await worksheetPosition(), { ...beforeColumns, column: 'Q', left: 0, inset: 0 });
  await verifyPagerFocus(nextColumns, false);
  await page.keyboard.press('Shift+Tab');
  await verifyPagerFocus(previousColumns, true);
  await page.keyboard.press('Enter');
  await grid.getByRole('columnheader', { name: 'A', exact: true }).waitFor();
  assert.deepEqual(await worksheetPosition(), { ...beforeColumns, column: 'A', left: 0, inset: 0 });
  await verifyPagerFocus(previousColumns, false);
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, sheetPaneWidth);
  assert.deepEqual(await toolbarLayout(), wideToolbar, 'Restoring the wider pane returns the toolbar to a single row.');
  await pin.click();
  await canvasTabs.getByRole('button', { name: '数据.xlsx', exact: true }).waitFor();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  const draft = await composer.inputValue();
  const coverage = await page.context().newCDPSession(page);
  const officeCodeRan = async () => {
    const { result } = await coverage.send('Profiler.takePreciseCoverage');
    return result.some(script => /\/excel-preview-[^/]+\.js$/.test(script.url) &&
      script.functions.some(fn => fn.ranges.some(range => range.count > 0)));
  };
  await coverage.send('Profiler.enable');
  await coverage.send('Profiler.startPreciseCoverage', { callCount: true });
  try {
    await composer.fill(draft + '核对工作表');
    await composer.fill(draft);
    assert.equal(await officeCodeRan(), false, 'Editing a chat draft does not rebuild the pinned worksheet.');
    await sheetPicker.selectOption('0');
    await grid.getByRole('cell', { name: '表格验收', exact: true }).waitFor();
    assert.equal(await officeCodeRan(), true, 'Changing sheets executes the packaged Office preview renderer.');
  } finally {
    await coverage.send('Profiler.stopPreciseCoverage');
    await coverage.detach();
  }
  await sheetPicker.selectOption('1');
  await grid.getByRole('cell', { name: '第二张工作表', exact: true }).waitFor();
  const { left, top } = await scrollSheet();
  await canvasTabs.getByRole('button', { name: '报告.pdf', exact: true }).click();
  await secondPage.waitFor();
  assert.ok(Math.abs(await pdfReader.evaluate(reader => reader.scrollTop) - pinnedPdfTop) <= 1);
  const pdfTabSize = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const size = window.getContentSize();
    window.setContentSize(size[0], 600);
    return size;
  });
  try {
    await page.waitForFunction(() => Math.abs(innerHeight * 1.25 - 600) <= 2);
    const before = await pdfReadingFrame(true);
    assert.ok(before.scrollTop > 0 && Math.abs(before.offset - before.inset) <= 1, JSON.stringify(before));
    await checkPdfRasterReleased(() => canvasTabs.getByRole('button', { name: '数据.xlsx', exact: true }).click());
    await grid.getByRole('cell', { name: '第二张工作表', exact: true }).waitFor();
    await grip.press('Home');
    await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
    await canvasTabs.getByRole('button', { name: '报告.pdf', exact: true }).click();
    await secondPage.waitFor();
    const reopened = await pdfReadingFrame(false);
    assert.ok(before.canvasWidth - reopened.canvasWidth > 40 &&
      reopened.scrollRange > before.scrollTop * reopened.canvasHeight / before.canvasHeight,
    `The narrower PDF can scroll to the original page position: ${JSON.stringify({ before, reopened })}`);
    console.log(`Pinned PDF reading position after resizing on another tab: ${JSON.stringify({ before, reopened })}`);
    assert.ok(Math.abs(reopened.offset - before.offset) <= 1,
      'Reopening the pinned PDF at another width retains the same page line.');
    await captureZoomed('-pdf-reopened-narrow-125');
    await grip.dblclick();
  } finally {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), pdfTabSize);
    await page.waitForFunction(height => Math.abs(innerHeight * 1.25 - height) <= 2, pdfTabSize[1]);
  }
  await checkPdfRasterReleased(() => preview.getByRole('button', { name: '关闭预览', exact: true }).click());
  await preview.getByRole('cell', { name: '第二张工作表', exact: true }).waitFor();
  assert.deepEqual(await grid.evaluate(element => [element.scrollLeft, element.scrollTop]), [left, top]);
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, windowWidth);

  await open('说明.docx');
  const wordParagraphAtBookmark = wordReader.getByText(wordBookmark, { exact: true });
  await wordParagraphAtBookmark.waitFor();
  const wordReadingPosition = marker => {
    const article = marker.closest('.word-preview');
    const reader = article.parentElement;
    const viewportTop = reader.getBoundingClientRect().top;
    return {
      width: reader.clientWidth, scrollTop: reader.scrollTop,
      offset: marker.getBoundingClientRect().top - viewportTop,
      first: [...article.children].find(block => block.getBoundingClientRect().bottom > viewportTop)?.textContent,
    };
  };
  await scrollToPreviewBlock(wordParagraphAtBookmark);
  const beforePin = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  await pin.press('Enter');
  const selectedWordTab = canvasTabs.getByRole('button', { name: '说明.docx', exact: true, pressed: true });
  assert.ok(await selectedWordTab.evaluate(tab => tab === document.activeElement),
    'Keyboard focus follows the preview into its pinned tab.');
  const beforeWordTabSwitch = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  assert.deepEqual(beforeWordTabSwitch, beforePin, 'Pinning the Word preview keeps its reading position.');
  assert.equal(beforeWordTabSwitch.first, wordBookmark);
  await open('数据.xlsx');
  await preview.getByRole('cell', { name: '表格验收', exact: true }).waitFor();
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await canvasTabs.getByRole('button', { name: '说明.docx', exact: true }).press('Enter');
  await wordParagraphAtBookmark.waitFor();
  const afterWordTabSwitch = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  assert.ok(afterWordTabSwitch.width < beforeWordTabSwitch.width && afterWordTabSwitch.scrollTop > beforeWordTabSwitch.scrollTop,
    'The narrower Word view rewraps the paragraphs above the bookmark.');
  assert.equal(afterWordTabSwitch.first, wordBookmark);
  assert.ok(Math.abs(afterWordTabSwitch.offset - beforeWordTabSwitch.offset) <= 1,
    `The Word bookmark retains its pixel offset: ${beforeWordTabSwitch.offset} → ${afterWordTabSwitch.offset}.`);
  await grip.dblclick();
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();

  const wordDiagram = wordReader.getByRole('img', { name: '验收流程图', exact: true });
  const wordReply = await page.evaluateHandle(() => {
    const NativeWorker = window.Worker;
    let packet;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (typeof data?.html !== 'string') return;
          packet = { htmlLength: data.html.length, embedsBase64: data.html.includes(';base64,'),
            images: data.images?.map(image => ({ type: image.type, length: image.bytes.byteLength,
              binary: image.bytes instanceof ArrayBuffer })) };
        }, { once: true });
      }
    };
    return () => {
      window.Worker = NativeWorker;
      return packet;
    };
  });
  let illustratedPacket;
  try {
    await open(illustratedWordName);
    await wordDiagram.evaluate(image => image.decode());
  } finally {
    illustratedPacket = await wordReply.evaluate(finish => finish());
    await wordReply.dispose();
  }
  assert.deepEqual(illustratedPacket?.images, [{ type: 'image/png', length: diagramBytes.length, binary: true }]);
  assert.ok(illustratedPacket.htmlLength < diagramBytes.length && !illustratedPacket.embedsBase64,
    'The Word worker sends the image bytes separately from the document markup.');
  await pin.press('Enter');
  await scrollToPreviewBlock(wordParagraphAtBookmark);
  const beforeIllustratedSwitch = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  assert.equal(beforeIllustratedSwitch.first, wordBookmark);
  await open('runner.js');
  await preview.locator('.code-file').waitFor();
  await canvasTabs.getByRole('button', { name: illustratedWordName, exact: true }).press('Enter');
  const reopenedIllustratedWord = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  await wordDiagram.evaluate(image => image.decode());
  const loadedIllustratedWord = await wordParagraphAtBookmark.evaluate(wordReadingPosition);
  console.log(`Word bookmark beneath a large image: ${JSON.stringify({ beforeIllustratedSwitch, reopenedIllustratedWord, loadedIllustratedWord })}`);
  for (const reading of [reopenedIllustratedWord, loadedIllustratedWord]) {
    assert.equal(reading.width, beforeIllustratedSwitch.width);
    assert.equal(reading.first, wordBookmark);
    assert.ok(Math.abs(reading.offset - beforeIllustratedSwitch.offset) <= 1,
      'The Word bookmark beneath an embedded image stays in view before and after image paint.');
  }
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();

  const debuggerSession = await page.context().newCDPSession(page);
  const parsedScripts = new Map();
  debuggerSession.on('Debugger.scriptParsed', ({ url, scriptId }) => {
    const name = url.match(/\/dist\/assets\/([^/]+\.js)$/)?.[1];
    if (name) parsedScripts.set(name, scriptId);
  });
  await debuggerSession.send('Debugger.enable');
  try {
    const beforeSyntax = new Set(parsedScripts.keys());
    await open('验收配置.toml');
    await preview.locator('.code-file .hljs-section').filter({ hasText: '[workbench]' }).waitFor();
    const newScripts = [...parsedScripts.keys()].filter(name => !beforeSyntax.has(name));
    assert.ok(newScripts.some(name => /^ini-[^/]+\.js$/.test(name)), `Expected the TOML grammar: ${newScripts}`);
    assert.ok(newScripts.every(name => !/^(javascript|xml|css|ruby|php|swift)-[^/]+\.js$/.test(name)),
      `Opening TOML loaded unrelated grammars: ${newScripts}`);
    const bytes = await Promise.all(newScripts.map(async name => ({ name, bytes: Buffer.byteLength(
      (await debuggerSession.send('Debugger.getScriptSource', { scriptId: parsedScripts.get(name) })).scriptSource),
    })));
    console.log(`Code preview scripts parsed for TOML: ${JSON.stringify(bytes)}`);
    await open('嵌入代码.html');
    await preview.locator('.code-file .css .hljs-selector-tag').filter({ hasText: /^body$/ }).waitFor();
    await preview.locator('.code-file .javascript .hljs-keyword').filter({ hasText: /^const$/ }).waitFor();
  } finally {
    await debuggerSession.detach();
  }
  await open('release-check.js');
  const wrap = preview.getByRole('button', { name: '自动换行', exact: true });
  const source = preview.locator('.code-file > code');
  const codeReader = preview.locator('.preview-content[data-kind="text"]');
  await source.waitFor();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  await codeReader.press('Home');
  assert.deepEqual(await readingFocus(codeReader), normalReadingFocus);
  await captureZoomed('-code-unwrapped-125');
  await wrap.press('Enter');
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  assert.ok(await source.evaluate((code, text) => {
    const reader = code.closest('.preview-content');
    const longLine = code.querySelector('[data-line="3"]');
    const comment = code.querySelector('[data-line="7"] .hljs-comment');
    return reader.scrollWidth === reader.clientWidth && longLine.offsetHeight > parseFloat(getComputedStyle(code).lineHeight)
      && Boolean(comment) && code.textContent.replaceAll('\r\n', '\n') === text;
  }, longCode), 'Wrapping keeps source lines and highlighting intact at 125% zoom.');
  const reopenSource = async () => {
    await open('runner.js');
    await source.filter({ hasText: 'const value = 7;' }).waitFor();
    assert.equal(await wrap.getAttribute('aria-pressed'), 'false', 'Wrapping is remembered for each file.');
    await open('release-check.js');
    await source.filter({ hasText: 'const workspace = {' }).waitFor();
  };
  await reopenSource();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true', 'An unpinned file reopens with wrapping already enabled.');
  await source.locator('[data-line="3"] .hljs-string').waitFor();
  await wrap.press('Enter');
  await reopenSource();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'false', 'Turning off wrapping applies to the next reopen.');
  await wrap.press('Enter');
  const wrapIndents = await source.evaluate(code => [
    [3, 6], [7, 3], [10, 20],
  ].map(([line, columns]) => {
    const content = code.querySelector(`[data-line="${line}"] > span`);
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const textRects = [];
    for (let node; (node = walker.nextNode());) {
      for (let index = 0; index < node.length; index++) {
        if (/\s/.test(node.data[index])) continue;
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        textRects.push(range.getBoundingClientRect());
      }
    }
    const first = textRects[0];
    const continuation = textRects.find(rect => rect.top > first.top + first.height / 2);
    const padding = parseFloat(getComputedStyle(content).paddingLeft);
    const origin = content.getBoundingClientRect().left + padding;
    const expected = Math.min(columns * first.width, 12 * first.width, (content.clientWidth - padding) * 0.2);
    return { line, first: first.left - origin, sourceIndent: columns * first.width,
      continuation: continuation ? continuation.left - origin : null, expected };
  }));
  for (const row of wrapIndents) {
    assert.ok(Math.abs(row.first - row.sourceIndent) <= 1 && row.continuation !== null &&
      Math.abs(row.continuation - row.expected) <= 1, `Source and continuation indentation: ${JSON.stringify(row)}`);
  }
  await captureZoomed('-code-wrapped-125');
  if (screenshot) {
    const oldIndent = await page.addStyleTag({ content: '.code-line > span { text-indent: 0; }' });
    try { await captureZoomed('-code-wrapped-125-before'); }
    finally { await oldIndent.evaluate(element => element.remove()); }
  }
  const codePaneWidth = await preview.evaluate(element => element.offsetWidth);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await codeReader.press('Home');
  const codeSpacing = () => codeReader.evaluate(reader => {
    const line = reader.querySelector('.code-line');
    const text = line.firstElementChild;
    const padding = parseFloat(getComputedStyle(text).paddingInlineStart);
    return {
      top: line.getBoundingClientRect().top - reader.getBoundingClientRect().top,
      gutter: text.getBoundingClientRect().left - line.getBoundingClientRect().left,
      textWidth: text.getBoundingClientRect().width - padding,
    };
  });
  const narrowSpacing = await codeSpacing();
  assert.ok(narrowSpacing.top === 8 && narrowSpacing.gutter === 28);
  assert.deepEqual(await readingFocus(codeReader), normalReadingFocus);
  const codeHeader = () => preview.locator(':scope > header').evaluate(header => {
    const box = element => element.getBoundingClientRect();
    const name = header.querySelector('.file-reference-name');
    const title = name.closest('strong');
    const icon = header.querySelector('.file-type-icon');
    const buttons = [...header.querySelectorAll('.preview-actions button')];
    const range = document.createRange();
    range.selectNodeContents(name);
    return {
      name: name.textContent,
      complete: [...name.children].every(span => span.scrollWidth === span.clientWidth) &&
        range.getBoundingClientRect().right <= box(title).right + 1,
      available: box(title).width,
      icon: box(icon).width > 0 && box(icon).right < box(title).left,
      controls: buttons.length,
      reachable: buttons.every(button => {
        const { x, y, width, height, right } = box(button);
        return width >= 24 && height >= 24 && right <= box(header).right &&
          button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    };
  });
  const compactHeader = await codeHeader();
  assert.ok(compactHeader.name === 'release-check.js' && compactHeader.complete && compactHeader.icon &&
    compactHeader.controls === 5 && compactHeader.reachable,
    `The complete filename, type icon and five actions fit in the 252px preview: ${JSON.stringify(compactHeader)}`);
  await captureZoomed('-code-header-compact-125');
  if (screenshot) {
    const originalSpacing = await page.addStyleTag({ content: `
      .preview > header:has(> .preview-location) {
        padding-inline: 12px;
        gap: 8px;
        & > .file-type-icon { width: 16px; height: 16px; }
        & .preview-actions { gap: 2px; }
        & .preview-actions .icon-button { width: 26px; }
      }
    ` });
    try {
      const originalHeader = await codeHeader();
      assert.ok(compactHeader.available - originalHeader.available >= 39);
      await captureZoomed('-code-header-compact-125-before');
    } finally {
      await originalSpacing.evaluate(element => element.remove());
    }
  }
  const codeWindowSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(740, 520);
    window.webContents.setZoomFactor(2);
  });
  await page.waitForFunction(() => innerWidth === 370 && innerHeight === 260);
  await page.locator('main[inert]').waitFor({ state: 'attached' });
  const overlayHeader = await codeHeader();
  assert.ok(overlayHeader.complete && overlayHeader.icon && overlayHeader.controls === 4 && overlayHeader.reachable,
    `The filename and actions stay readable in the 200% preview overlay: ${JSON.stringify(overlayHeader)}`);
  await page.waitForFunction(() => {
    const list = document.querySelector('.file-list');
    const file = list?.querySelector('button[aria-current="true"]');
    if (!file || file.getAttribute('aria-label') !== 'release-check.js') return false;
    const row = file.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    return list.scrollTop > 0 && row.top >= viewport.top - 0.5 && row.bottom <= viewport.bottom + 0.5;
  });
  const currentFile = sidebar.getByRole('button', { name: 'release-check.js', exact: true });
  const narrowFile = await currentFile.evaluate(file => {
    const name = file.querySelector('.file-reference-name');
    const range = document.createRange();
    range.selectNodeContents(name);
    const list = file.closest('.file-list');
    const { right } = file.getBoundingClientRect();
    return { listWidth: list.clientWidth, gutter: list.offsetWidth - list.clientWidth,
      prefixWidth: name.firstElementChild.clientWidth, prefixScrollWidth: name.firstElementChild.scrollWidth,
      trailingSpace: right - range.getBoundingClientRect().right };
  });
  assert.ok(narrowFile.prefixScrollWidth === narrowFile.prefixWidth && narrowFile.trailingSpace >= 1,
    `The current file name fits in the narrow sidebar at 200%: ${JSON.stringify(narrowFile)}.`);
  await codeReader.press('Home');
  const overlaySpacing = await codeSpacing();
  assert.ok(overlaySpacing.top === 8 && overlaySpacing.gutter === 28);
  assert.deepEqual(await readingFocus(codeReader), normalReadingFocus);
  await captureZoomed('-code-header-overlay-200');
  if (screenshot) {
    const originalCodeSpacing = await page.addStyleTag({ content: `
      .preview-content:has(> .code-file) {
        --code-gutter-min: 32px;
        --code-number-padding: 8px;
        --code-text-inset: 12px;
        padding-block-start: 16px;
        padding-inline-end: var(--preview-gutter);
      }
    ` });
    try {
      const original = await codeSpacing();
      assert.ok(original.top - overlaySpacing.top === 8 && overlaySpacing.textWidth - original.textWidth >= 12,
        `The compact code body gains visible space: ${JSON.stringify({ original, overlaySpacing })}`);
      await captureZoomed('-code-spacing-overlay-200-before');
    } finally {
      await originalCodeSpacing.evaluate(element => element.remove());
    }
  }
  const fileList = sidebar.locator('.file-list');
  await currentFile.press('End');
  await page.waitForFunction(() => {
    const list = document.querySelector('.file-list');
    const last = Number(list.dataset.items) - 1;
    return list.contains(document.activeElement) && Number(document.activeElement.dataset.fileIndex) === last;
  });
  const sidebarScrollTop = () => fileList.evaluate(async list => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return list.scrollTop;
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 560));
  await page.waitForFunction(() => innerHeight === 280);
  const browsedPosition = await sidebarScrollTop();
  assert.ok(await currentFile.evaluate(file => file.getBoundingClientRect().bottom <= file.closest('.file-list').getBoundingClientRect().top));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
  await page.waitForFunction(() => innerHeight === 260);
  assert.equal(await sidebarScrollTop(), browsedPosition, 'Resizing preserves manual browsing away from the current file.');

  await app.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(...size);
    window.webContents.setZoomFactor(1.25);
  }, codeWindowSize);
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  assert.deepEqual(await fileList.evaluate(list => ({
    width: getComputedStyle(list, '::-webkit-scrollbar').width,
    endButtons: getComputedStyle(list, '::-webkit-scrollbar-button').display,
  })), { width: '6px', endButtons: 'none' }, 'The workspace file list uses the workbench scrollbar at 125%.');
  if (screenshot && await fileList.evaluate(list => list.scrollHeight > list.clientHeight)) {
    await page.mouse.move(0, 0);
    await captureZoomed('-workspace-file-list-125');
    const nativeFileScrollbar = await page.addStyleTag({ content: '.file-list { scrollbar-width: thin; }' });
    try { await captureZoomed('-workspace-file-list-before-125'); }
    finally { await nativeFileScrollbar.evaluate(element => element.remove()); }
  }
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, codePaneWidth);
  await source.evaluate(code => {
    code.closest('.preview-content').focus({ preventScroll: true });
    const range = document.createRange();
    range.setStartBefore(code.firstElementChild);
    range.setEndAfter(code.querySelector('[data-line="8"]'));
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.press('Control+c');
  assert.equal((await app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n'),
    longCode.split('\n').slice(0, 8).join('\n'));
  await source.evaluate(code => {
    document.getSelection().removeAllRanges();
    const reader = code.closest('.preview-content');
    reader.scrollTop += code.querySelector('[data-line="24"]').getBoundingClientRect().top - reader.getBoundingClientRect().top + 2;
  });
  const readingLine = () => source.evaluate(code => {
    const reader = code.closest('.canvas-rendered, .preview-content');
    const viewportTop = reader.getBoundingClientRect().top;
    if (code.parentElement.hasAttribute('data-wrap')) {
      return Number([...code.children].find(line => line.getBoundingClientRect().bottom > viewportTop)?.dataset.line);
    }
    return Math.floor((viewportTop - code.getBoundingClientRect().top) / parseFloat(getComputedStyle(code).lineHeight)) + 1;
  });
  assert.equal(await readingLine(), 24);
  await wrap.press('Enter');
  assert.equal(await readingLine(), 24);
  await wrap.press('Enter');
  assert.equal(await readingLine(), 24);
  const codeTop = await codeReader.evaluate(reader => reader.scrollTop);
  await pin.click();
  await open('runner.js');
  await source.filter({ hasText: 'const value = 7;' }).waitFor();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
  await canvasTabs.getByRole('button', { name: 'release-check.js', exact: true }).click();
  await source.locator('[data-line="24"]').waitFor({ state: 'attached' });
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  assert.ok(Math.abs(await codeReader.evaluate(reader => reader.scrollTop) - codeTop) <= 1);
  await preview.getByRole('button', { name: '在画布中编辑', exact: true }).click();
  const canvasReader = preview.locator('.canvas-rendered');
  const canvasView = preview.getByRole('group', { name: '画布视图', exact: true });
  await preview.getByRole('textbox', { name: '画布内容', exact: true }).waitFor();
  assert.equal(await wrap.count(), 0, 'Wrapping applies to the Canvas reader.');
  await canvasView.getByRole('button', { name: '预览', exact: true }).press('Enter');
  await canvasReader.locator('[data-line="24"]').waitFor({ state: 'attached' });
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  assert.equal(await readingLine(), 24, 'Opening the wrapped file in Canvas preserves the source line.');
  await wrap.press('Enter');
  assert.equal(await readingLine(), 24);
  await wrap.press('Enter');
  assert.equal(await readingLine(), 24);
  await open('runner.js');
  await source.filter({ hasText: 'const value = 7;' }).waitFor();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
  await canvasTabs.getByRole('button', { name: 'release-check.js', exact: true }).click();
  await canvasReader.locator('[data-line="24"]').waitFor({ state: 'attached' });
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  assert.equal(await readingLine(), 24, 'Switching back restores the Canvas wrap and reading position.');
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await canvasReader.press('Home');
  assert.ok(await canvasReader.evaluate(reader => reader.scrollWidth === reader.clientWidth));
  assert.ok(await wrap.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return width >= 24 && height >= 24 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), 'The Canvas wrap control fits at 125% with a narrow right pane.');
  await captureZoomed('-workspace-canvas-code-wrapped-125');
  await wrap.press('Enter');
  assert.ok(await canvasReader.evaluate(reader => reader.scrollWidth > reader.clientWidth));
  await captureZoomed('-workspace-canvas-code-unwrapped-125');
  await wrap.press('Enter');
  await source.evaluate(code => {
    code.closest('.canvas-rendered').focus({ preventScroll: true });
    const range = document.createRange();
    range.setStartBefore(code.querySelector('[data-line="3"]'));
    range.setEndAfter(code.querySelector('[data-line="8"]'));
    document.getSelection().removeAllRanges();
    document.getSelection().addRange(range);
  });
  await page.keyboard.press('Control+c');
  assert.equal((await app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n'),
    longCode.split('\n').slice(2, 8).join('\n'), 'Copy uses source line breaks in the wrapped Canvas.');
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, codePaneWidth);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, windowWidth);

  const syntaxReply = await page.evaluateHandle(() => {
    const NativeWorker = window.Worker;
    let request;
    window.Worker = class extends NativeWorker {
      postMessage(message, ...args) {
        if (message?.language === 'javascript' && message.text?.startsWith('const operation1 =')) {
          const pending = request = { worker: this, terminated: false, receive: this.onmessage };
          this.onmessage = event => { pending.result = event.data; };
        }
        super.postMessage(message, ...args);
      }
      terminate() {
        if (request?.worker === this) request.terminated = true;
        super.terminate();
      }
    };
    return {
      status: () => ({ ready: request?.result instanceof Uint32Array, terminated: request?.terminated }),
      reset: () => { request = undefined; },
      deliver: () => {
        const { worker, result, receive, terminated } = request;
        if (!terminated) worker.onmessage = receive;
        worker.dispatchEvent(new MessageEvent('message', { data: result }));
      },
      restore: () => { window.Worker = NativeWorker; },
    };
  });
  try {
    await open('workspace-history.js');
    const history = source.filter({ hasText: 'const operation550' });
    await history.waitFor();
    const readableSource = await history.elementHandle();
    await page.waitForFunction(reply => reply.status().ready, syntaxReply);
    await codeReader.press('PageDown');
    await page.waitForFunction(() => document.activeElement.matches('.preview-content') && document.activeElement.scrollTop > 60);
    const bookmark = await history.evaluate(code => {
      const text = code.firstChild;
      if (text?.nodeType !== Node.TEXT_NODE || !text.data.startsWith('const operation1')) {
        throw new Error('The source must remain plain until the held syntax reply is delivered.');
      }
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 'const operation1'.length);
      document.getSelection().removeAllRanges();
      document.getSelection().addRange(range);
      return code.closest('.preview-content').scrollTop;
    });
    await syntaxReply.evaluate(reply => reply.deliver());
    assert.ok((await syntaxReply.evaluate(reply => reply.status())).terminated);
    await preview.locator('.code-file[data-syntax-highlighted]').waitFor();
    assert.ok(await history.evaluate(code => {
      const first = CSS.highlights.get('span-code-keyword')?.values().next().value;
      return first?.startContainer === code.firstChild && first.endContainer === code.firstChild &&
        code.firstChild.data.slice(first.startOffset, first.endOffset) === 'const';
    }), 'The first keyword is colored on the original source text.');
    assert.equal(await page.evaluate(() => document.getSelection().toString()), 'const operation1');
    await history.evaluate(code => code.ownerDocument.getSelection().removeAllRanges());
    assert.ok(await history.evaluate((code, original) => code === original, readableSource),
      'The code layout stays mounted as the first syntax colors arrive.');
    await readableSource.dispose();
    assert.ok(await codeReader.evaluate((reader, top) =>
      reader === document.activeElement && reader.scrollTop === top, bookmark),
    'Highlighting leaves the visible source and keyboard focus at the reading position.');

    await syntaxReply.evaluate(reply => reply.reset());
    await open('runner.js');
    await open('workspace-history.js');
    await history.waitFor();
    await page.waitForFunction(reply => reply.status().ready, syntaxReply);
    await open('runner.js');
    const runner = source.filter({ hasText: 'const value = 7;' });
    await runner.waitFor();
    assert.ok((await syntaxReply.evaluate(reply => reply.status())).terminated);
    await syntaxReply.evaluate(reply => reply.deliver());
    await runner.locator('.hljs-keyword').first().waitFor();
    assert.equal((await runner.textContent()).replaceAll('\r\n', '\n'), script);
    assert.equal(await runner.evaluate(() => CSS.highlights.has('span-code-keyword')), false);
  } finally {
    await syntaxReply.evaluate(reply => reply.restore());
    await syntaxReply.dispose();
  }
  console.log('Verified readable and selectable source before highlighting, stable reading position, and canceled syntax work.');

  await open('runner.js');
  const keyword = preview.locator('.code-file .hljs-keyword').filter({ hasText: /^const$/ });
  await keyword.waitFor();
  assert.ok(await keyword.evaluate(node => getComputedStyle(node).color !== getComputedStyle(node.parentElement).color));
  assert.deepEqual(await codeReader.evaluate(reader => ({
    width: getComputedStyle(reader).scrollbarWidth,
    height: getComputedStyle(reader, '::-webkit-scrollbar').height,
    endButtons: getComputedStyle(reader, '::-webkit-scrollbar-button').display,
  })), { width: 'auto', height: '8px', endButtons: 'none' },
    'Code previews use the same scrollbar as code in the conversation.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-code-highlight.png') });
  const lineNumbers = preview.locator('.code-line-numbers');
  assert.equal(await lineNumbers.getAttribute('data-line-numbers'), '1\n2\n3\n4');
  assert.ok(await lineNumbers.evaluate((gutter, source) => {
    const file = gutter.closest('.code-file');
    const viewport = file.closest('.preview-content');
    const left = gutter.getBoundingClientRect().left;
    viewport.scrollLeft = viewport.scrollWidth;
    return viewport.scrollLeft > 0 && Math.abs(gutter.getBoundingClientRect().left - left) <= 1 &&
      Math.abs(gutter.offsetHeight - 4 * parseFloat(getComputedStyle(file).lineHeight)) <= 1 &&
      file.textContent.replaceAll('\r\n', '\n') === source;
  }, script), 'Code numbers stay aligned through blank lines and horizontal scrolling, and the selectable text stays intact.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-code-line-numbers-scrolled.png') });
  await lineNumbers.evaluate(gutter => { gutter.closest('.preview-content').scrollLeft = 0; });
  await preview.getByRole('button', { name: '在画布中编辑', exact: true }).click();
  const editor = preview.getByRole('textbox', { name: '画布内容', exact: true });
  const mode = preview.getByRole('group', { name: '画布视图', exact: true });
  const editMode = mode.getByRole('button', { name: '编辑', exact: true });
  const previewMode = mode.getByRole('button', { name: '预览', exact: true });
  await editor.waitFor();
  assert.equal(await editor.inputValue(), script);
  await verifyComposerIsolation(page, sidebar.getByRole('button', { name: 'runner.js', exact: true }),
    sidebar.getByRole('button', { name: 'release-check.js', exact: true }), editor, mode);
  const editorType = () => editor.evaluate(element => {
    const { fontFamily, fontSize, lineHeight } = getComputedStyle(element);
    const text = document.createElement('canvas').getContext('2d');
    text.font = `${fontSize} ${fontFamily}`;
    return { fontFamily, fontSize, lineHeight, widthRatio: text.measureText('WWWW').width / text.measureText('iiii').width };
  });
  assert.ok(Math.abs((await editorType()).widthRatio - 1) < 0.01, 'Code editing uses fixed-width glyphs.');
  const edited = script.replace('7', '19');
  const saveCode = preview.getByRole('button', { name: '保存', exact: true });
  assert.equal(await saveCode.isEnabled(), false);
  await editor.fill(edited);
  assert.equal(await saveCode.isEnabled(), true);
  await editor.fill(script);
  assert.equal(await saveCode.isEnabled(), false, 'Reverting a CRLF file to its saved text clears the dirty state.');
  await editor.fill(edited);
  const saveMonitor = await app.evaluateHandle(({ BrowserWindow, ipcMain }) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
    const channel = 'span:request';
    const forward = ipcMain._invokeHandlers.get(channel);
    if (!forward) throw new Error('The workbench request handler is unavailable');
    let release, requests = 0;
    const gate = new Promise(resolve => { release = resolve; });
    ipc.handle(channel, async (event, method, params) => {
      if (method === 'files.save' && params?.path === 'runner.js') {
        requests++;
        await gate;
      }
      return forward(event, method, params);
    });
    return { release, requests: () => requests, dispose() { release(); ipc.removeHandler(channel); } };
  });
  try {
    const focusedSave = value => preview.getByRole('button', { name: value, exact: true })
      .evaluate(element => element === document.activeElement && element.getAttribute('aria-disabled') === 'true');
    await saveCode.press('Enter');
    await preview.getByRole('button', { name: '正在保存…', exact: true }).waitFor();
    assert.ok(await focusedSave('正在保存…'), 'The save position keeps focus while the write is pending.');
    await saveMonitor.evaluate(monitor => monitor.release());
    await preview.getByRole('status').getByText('已保存', { exact: true }).waitFor();
    assert.ok(await focusedSave('已保存'), 'The save position keeps focus after the write.');
    assert.equal(await saveCode.count(), 0, 'Save confirmation occupies the same slot as the save control.');
    await editor.press('Control+s');
    await page.evaluate(cwd => window.span.request('files.list', { cwd, path: '' }), workspace);
    assert.equal(await saveMonitor.evaluate(monitor => monitor.requests()), 1, 'A clean Canvas shortcut must not write again.');
  } finally {
    await saveMonitor.evaluate(monitor => monitor.dispose());
    await saveMonitor.dispose();
  }
  assert.equal(await readFile(join(workspace, 'runner.js'), 'utf8'), edited.replaceAll('\n', '\r\n'));
  await preview.getByRole('button', { name: '新建画布', exact: true }).click();
  await preview.getByRole('textbox', { name: '文件名', exact: true }).fill('验收文稿.md');
  await editor.fill([
    '# 工作区画布', '',
    '并排编辑时保留会话。发布前对照 Windows 和 EL8 两份验收记录，确认 Canvas 和文件预览可以同时使用。', '',
    '## 交付前复查', '',
    '- 打开 Markdown 文稿，核对中文与 English 的换行。',
    '- 用 Control+S 保存，再从工作区打开同一份文件。', '',
  ].join('\n'));
  await canvasTabs.getByRole('button', { name: 'runner.js', exact: true }).click();
  assert.equal(await editor.inputValue(), edited);
  await canvasTabs.getByRole('button', { name: '验收文稿.md', exact: true }).click();
  assert.match(await editor.inputValue(), /并排编辑时保留会话/);
  assert.equal(await editMode.getAttribute('aria-pressed'), 'true');
  assert.equal(await previewMode.getAttribute('aria-pressed'), 'false');
  const singleHeader = () => canvasTabs.evaluate(tabs => {
    const header = tabs.closest('.preview > header');
    const active = tabs.querySelector('[aria-pressed="true"]');
    if (!header || !active || header.querySelector('.preview-location')) return false;
    const bounds = header.getBoundingClientRect();
    const controls = header.querySelectorAll('.preview-actions button');
    const activeBox = active.getBoundingClientRect();
    const listBox = tabs.getBoundingClientRect();
    return bounds.height <= 40 && activeBox.left >= listBox.left - 1 && activeBox.right <= listBox.right + 1 &&
      [...controls].every(button => {
        const { x, y, width, height, right } = button.getBoundingClientRect();
        return right <= bounds.right && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
  });
  assert.ok(await singleHeader(), 'The selected tab and preview actions share a single row.');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas.png') });
  const standardWidth = await page.evaluate(() => innerWidth);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth - width / 1.25) <= 2, standardWidth);
  assert.ok(await singleHeader(), 'Canvas keeps its tab and actions reachable at 125% zoom.');
  assert.ok(await editor.evaluate(element => document.activeElement === element));
  assert.ok(await editor.evaluate(element => {
    const style = getComputedStyle(element);
    return element.matches(':focus-visible') && style.borderInlineStartWidth === '0px' && style.boxShadow !== 'none';
  }), 'The focused editor has an inset indicator instead of a colored pane edge.');
  if (screenshot) {
    // Capture the client area through Electron to keep the full window at non-default zoom.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const png = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG().toString('base64');
    });
    await writeFile(screenshot.replace(/\.png$/, '-workspace-canvas-125.png'), Buffer.from(png, 'base64'));
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => Math.abs(innerWidth - width) <= 2, standardWidth);
  const standardPaneWidth = await preview.evaluate(element => element.offsetWidth);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const activeTab = canvasTabs.getByRole('button', { pressed: true });
  const tabSwitch = preview.getByRole('button', { name: '切换右侧标签', exact: true });
  assert.equal(await activeTab.getAttribute('aria-description'), '未保存');
  assert.ok(await canvasTabs.evaluate(list => list.scrollWidth === list.clientWidth),
    'Two short tabs fit without a scrollbar in the 252-pixel pane.');
  await tabSwitch.waitFor({ state: 'hidden' });
  const longDraftName = '工作台发布检查和多平台并排编辑复查记录.md';
  const canvasFilename = preview.getByRole('textbox', { name: '文件名', exact: true });
  const narrowNamingToolbar = (minWidth, singleRow = true) => mode.evaluate((group, { minWidth, singleRow }) => {
    const toolbar = group.closest('.canvas-toolbar');
    const field = toolbar.querySelector('input').getBoundingClientRect();
    const switcher = group.getBoundingClientRect();
    const save = toolbar.querySelector('.canvas-save').getBoundingClientRect();
    const aligned = box => Math.abs((field.top + field.bottom) - (box.top + box.bottom)) <= 2;
    const modePlacement = singleRow ? aligned(switcher) && switcher.right <= field.left : field.top >= switcher.bottom;
    const labels = toolbar.querySelectorAll('.canvas-mode-switch button > span, .canvas-save > span');
    return field.width >= minWidth && toolbar.scrollWidth === toolbar.clientWidth &&
      modePlacement && aligned(save) && field.right <= save.left &&
      [...labels].every(label => (getComputedStyle(label).display !== 'none') === !singleRow) &&
      [...toolbar.querySelectorAll('button')].every(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
  }, { minWidth, singleRow });
  await verifyCanvasDraftIsolation(page, editor, () => canvasFilename.fill(longDraftName));
  const waitForVisibleDraftTab = () => page.waitForFunction(() => {
    const list = document.querySelector('.canvas-tab-list');
    const active = list?.querySelector('[aria-pressed="true"]');
    const dot = active?.querySelector('i');
    const label = active?.querySelector('.file-reference-name');
    const prefix = label?.firstElementChild;
    if (!dot || !prefix || list.scrollWidth <= list.clientWidth) return false;
    const suffix = document.createRange();
    suffix.selectNode(label.lastChild);
    const outer = list.getBoundingClientRect();
    const tab = active.getBoundingClientRect();
    const marker = dot.getBoundingClientRect();
    return tab.left >= outer.left - 1 && tab.right <= outer.right + 1 &&
      marker.right <= outer.right && suffix.getBoundingClientRect().right < marker.left &&
      label.lastChild.textContent === '.md' &&
      prefix.clientWidth >= 4 * parseFloat(getComputedStyle(prefix).fontSize) && prefix.scrollWidth > prefix.clientWidth;
  });
  const tabRowAligned = () => activeTab.evaluate(tab => {
    const centerY = element => {
      const { top, height } = element.getBoundingClientRect();
      return top + height / 2;
    };
    const header = tab.closest('.preview-tab-header');
    const controls = [...header.querySelectorAll('.canvas-tab-switch, .preview-actions button')];
    return controls.length > 1 && controls.every(button => Math.abs(centerY(button) - centerY(tab)) <= 1);
  });
  await waitForVisibleDraftTab();
  await tabSwitch.waitFor();
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, standardPaneWidth);
  await tabSwitch.waitFor({ state: 'hidden' });
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await waitForVisibleDraftTab().catch(async error => {
    const geometry = await canvasTabs.evaluate(list => {
      const active = list.querySelector('[aria-pressed="true"]');
      const label = active.querySelector('.file-reference-name');
      const suffix = document.createRange();
      suffix.selectNode(label.lastChild);
      return { left: list.scrollLeft, width: list.clientWidth, content: list.scrollWidth,
        list: list.getBoundingClientRect().toJSON(), active: active.getBoundingClientRect().toJSON(),
        suffix: suffix.getBoundingClientRect().toJSON(), dot: active.querySelector('i').getBoundingClientRect().toJSON(),
        focus: document.activeElement.className };
    });
    throw new Error(`The active draft tab was clipped after narrowing the pane: ${JSON.stringify(geometry)}`, { cause: error });
  });
  assert.equal(await activeTab.getAttribute('title'), longDraftName);
  assert.ok(await tabRowAligned(), 'The active tab and the header controls remain aligned above the scrollbar.');
  const tabBarColor = () => canvasTabs.evaluate(element => getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor);
  const tabBarChrome = () => canvasTabs.evaluate(element => ({
    height: getComputedStyle(element, '::-webkit-scrollbar').height,
    endButtons: getComputedStyle(element, '::-webkit-scrollbar-button').display,
  }));
  const idleTabBar = 'rgba(0, 0, 0, 0)';
  await page.mouse.move(0, 0);
  assert.equal(await tabBarColor(), idleTabBar);
  assert.deepEqual(await tabBarChrome(), { height: '8px', endButtons: 'none' });
  assert.ok(await grip.evaluate(element => {
    const mark = getComputedStyle(element, '::after');
    return element.matches(':focus-visible') && parseFloat(mark.height) === 36 && mark.outlineStyle === 'solid';
  }), 'Keyboard focus should mark the middle of the separator.');
  if (screenshot) {
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas-long-tab.png') });
    const oldChrome = await page.addStyleTag({ content: `
      .canvas-tab-list { scrollbar-width: thin; scrollbar-color: #ffffff24 transparent; }
      .preview-grip:focus-visible::after {
        inset: 0 3px;
        width: auto;
        height: auto;
        margin: 0;
        border-radius: 0;
        border-inline-start: 3px solid var(--accent);
        background: transparent;
        outline: none;
      }
    ` });
    try {
      await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas-long-tab-before.png') });
    } finally {
      await oldChrome.evaluate(element => element.remove());
    }
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth - width / 1.25) <= 2, standardWidth);
  await waitForVisibleDraftTab();
  assert.ok(await tabRowAligned(), 'The overflow tab row stays aligned at 125% zoom.');
  assert.ok(await narrowNamingToolbar(132), 'A new Canvas keeps its name, view controls, and save action on one row at 125%.');
  const runnerTab = canvasTabs.getByRole('button', { name: 'runner.js', exact: true });
  const shortFilenameFits = () => runnerTab.evaluate(tab => {
    const label = tab.querySelector('.file-reference-name');
    const prefix = label.firstElementChild;
    const extension = document.createRange();
    extension.selectNode(label.lastChild);
    return prefix.textContent === 'runner' && prefix.scrollWidth <= prefix.clientWidth &&
      label.lastChild.textContent === '.js' && extension.getBoundingClientRect().right <= label.getBoundingClientRect().right + 1;
  });
  assert.ok(await shortFilenameFits(), 'The short inactive filename fits its narrow tab before it receives keyboard focus.');
  await captureZoomed('-workspace-canvas-long-tab-125');
  const focused = locator => locator.evaluate(element => element === document.activeElement);
  const draftBeforeTabNavigation = await editor.inputValue();
  await activeTab.focus();
  await page.keyboard.press('ArrowLeft');
  assert.ok(await focused(runnerTab), 'Left reveals the preceding tab at 125% zoom.');
  assert.ok(await runnerTab.evaluate(tab => {
    const strip = tab.parentElement.getBoundingClientRect();
    const bounds = tab.getBoundingClientRect();
    return tab.matches(':focus-visible') && bounds.left >= strip.left - 1 && bounds.right <= strip.right + 1;
  }), 'The entire short filename is visible in the focused tab.');
  assert.ok(await shortFilenameFits());
  assert.equal(await activeTab.getAttribute('title'), longDraftName);
  assert.equal(await editor.inputValue(), draftBeforeTabNavigation);
  assert.deepEqual(await tabBarChrome(), { height: '8px', endButtons: 'none' });
  await captureZoomed('-workspace-canvas-keyboard-125');
  if (screenshot) {
    const nativeTabBar = await page.addStyleTag({
      content: '.canvas-tab-list { scrollbar-width: thin; scrollbar-color: #ffffff45 transparent; }',
    });
    try { await captureZoomed('-workspace-canvas-keyboard-before-125'); }
    finally { await nativeTabBar.evaluate(element => element.remove()); }
  }
  assert.ok(await shortFilenameFits(), 'The focused filename still fits after the native capture settles.');
  await page.keyboard.press('ArrowRight');
  assert.ok(await focused(activeTab));
  await page.keyboard.press('Home');
  assert.ok(await focused(runnerTab));
  await page.keyboard.press('End');
  assert.ok(await focused(activeTab));
  await waitForVisibleDraftTab();
  await editor.press('Control+Home');
  assert.ok((await editorType()).widthRatio > 1.5, 'Markdown editing uses proportional glyphs at 125% zoom.');
  await captureZoomed('-workspace-canvas-editor-125');
  if (screenshot) {
    const originalType = await page.addStyleTag({ content: '.canvas-editor[data-format="markdown"] textarea { font: 12px / 20px var(--mono); }' });
    try { await captureZoomed('-workspace-canvas-editor-before-125'); }
    finally { await originalType.evaluate(element => element.remove()); }
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => Math.abs(innerWidth - width) <= 2, standardWidth);
  await waitForVisibleDraftTab();
  await canvasTabs.hover();
  assert.notEqual(await tabBarColor(), idleTabBar, 'Hovering the tab strip reveals its scrollbar.');
  await canvasTabs.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  assert.ok(await canvasTabs.evaluate(element => element.scrollLeft > 0), 'The tab strip has overflow to scroll.');
  await page.mouse.wheel(-300, 0);
  await page.waitForFunction(element => element.scrollLeft <= 1, await canvasTabs.elementHandle());
  await page.mouse.move(0, 0);
  await activeTab.focus();
  assert.notEqual(await tabBarColor(), idleTabBar, 'Keyboard focus keeps the tab scrollbar visible.');
  const tabPicker = preview.getByRole('region', { name: '已打开的右侧标签', exact: true });
  await tabSwitch.press('Enter');
  await tabPicker.waitFor();
  const selectedDraft = tabPicker.getByRole('button', { pressed: true });
  assert.equal(await selectedDraft.getAttribute('aria-label'), longDraftName);
  assert.equal(await selectedDraft.getAttribute('aria-description'), '未保存');
  const pickerName = selectedDraft.locator('.canvas-tab-name');
  assert.equal(await pickerName.textContent(), longDraftName);
  assert.ok(await pickerName.evaluate(label => {
    const text = document.createRange();
    text.selectNodeContents(label);
    const lines = [...text.getClientRects()];
    const bounds = label.getBoundingClientRect();
    const row = label.closest('button').getBoundingClientRect();
    return lines.length > 1 && lines.every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1 &&
      line.top >= row.top && line.bottom <= row.bottom);
  }), 'The picker wraps the complete filename inside its row beside the status and check mark.');
  await page.waitForFunction(() => document.activeElement.matches('.canvas-tab-picker [aria-pressed="true"]'));
  assert.ok(await tabPicker.evaluate(panel => {
    const header = panel.closest('.preview-tab-header').getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    return bounds.left >= header.left && bounds.right <= header.right && bounds.top >= header.bottom;
  }), 'The tab picker fits below the preview header inside the pane.');
  await captureZoomed('-workspace-canvas-tab-picker');
  await page.keyboard.press('Escape');
  await tabPicker.waitFor({ state: 'hidden' });
  assert.ok(await tabSwitch.evaluate(element => element === document.activeElement), 'Escape returns to the tab switcher.');
  assert.equal(await canvasFilename.inputValue(), longDraftName);
  await tabSwitch.press('Enter');
  await page.waitForFunction(() => document.activeElement.matches('.canvas-tab-picker [aria-pressed="true"]'));
  const pickerRunner = tabPicker.getByRole('button', { name: 'runner.js', exact: true });
  await page.keyboard.press('ArrowUp');
  assert.ok(await focused(pickerRunner));
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(selectedDraft));
  await page.keyboard.press('Home');
  assert.ok(await focused(pickerRunner));
  await page.keyboard.press('End');
  assert.ok(await focused(selectedDraft));
  assert.equal(await editor.inputValue(), draftBeforeTabNavigation);
  await page.keyboard.press('Shift+Tab');
  assert.ok(await focused(pickerRunner));
  await page.keyboard.press('Enter');
  await tabPicker.waitFor({ state: 'hidden' });
  assert.equal(await editor.inputValue(), edited);
  const canvasModeLabels = () => mode.locator('button > span, .canvas-current-mode').evaluateAll(labels =>
    labels.filter(label => label.getClientRects().length).map(label => label.textContent));
  const modeTargets = () => mode.getByRole('button').evaluateAll(buttons => buttons.map(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return { x, y, width, height, reachable: button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
  }));
  const statusFits = () => preview.locator('.canvas-save-status').evaluate(status => {
    const toolbar = status.closest('.canvas-toolbar');
    const group = toolbar.querySelector('.canvas-mode-switch').getBoundingClientRect();
    const bounds = status.getBoundingClientRect();
    const row = toolbar.getBoundingClientRect();
    return status.textContent === '已保存' && status.clientWidth > 0 && status.scrollWidth <= status.clientWidth &&
      group.right <= bounds.left && bounds.right <= row.right && !toolbar.querySelector('.canvas-save');
  });
  assert.deepEqual(await canvasModeLabels(), ['编辑'], 'The narrow saved Canvas identifies its current mode.');
  assert.ok(await statusFits(), 'The saved status stays readable beside the mode without a second save control.');
  const editTargets = await modeTargets();
  assert.equal(editTargets.length, 2);
  assert.ok(editTargets.every(target => target.reachable));
  await previewMode.press('Enter');
  assert.deepEqual(await canvasModeLabels(), ['预览']);
  assert.ok(await statusFits());
  assert.deepEqual(await modeTargets(), editTargets, 'The two compact mode targets stay in place when the selection changes.');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth - width / 1.25) <= 2, standardWidth);
  assert.deepEqual(await canvasModeLabels(), ['预览']);
  assert.ok(await statusFits());
  const inactiveDraft = canvasTabs.getByRole('button', { name: longDraftName, exact: true });
  await tabSwitch.waitFor({ state: 'hidden' });
  assert.ok(await inactiveDraft.evaluate(tab => {
    const label = tab.querySelector('.file-reference-name');
    const prefix = label.firstElementChild;
    const extension = document.createRange();
    extension.selectNode(label.lastChild);
    const bounds = extension.getBoundingClientRect();
    const marker = tab.querySelector('i').getBoundingClientRect();
    return tab.getAttribute('aria-pressed') === 'false' && label.lastChild.textContent === '.md' &&
      prefix.scrollWidth > prefix.clientWidth && prefix.clientWidth >= 3 * parseFloat(getComputedStyle(prefix).fontSize) &&
      bounds.left >= prefix.getBoundingClientRect().right - 1 && bounds.right <= label.getBoundingClientRect().right + 1 &&
      bounds.right < marker.left && marker.right <= tab.getBoundingClientRect().right;
  }), 'A clipped inactive tab keeps the beginning, full extension and unsaved marker even without an overflow picker.');
  await captureZoomed('-workspace-canvas-saved-toolbar-125');
  if (screenshot) {
    const previousMode = await page.addStyleTag({ content: `
      .canvas-toolbar:not([data-naming]) .canvas-current-mode { display: none; }
      .canvas-toolbar:not([data-naming]) .canvas-mode-switch button[aria-pressed="true"] > span { display: inline; }
    ` });
    try { await captureZoomed('-workspace-canvas-saved-toolbar-before-125'); }
    finally { await previousMode.evaluate(element => element.remove()); }
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => Math.abs(innerWidth - width) <= 2, standardWidth);
  await grip.press('ArrowLeft');
  await grip.press('ArrowLeft');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth >= 299);
  assert.deepEqual(await canvasModeLabels(), ['编辑', '预览']);
  assert.ok(await statusFits());
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const editCommit = await preview.evaluateHandle(panel => ({ ready: new Promise(resolve => {
    const observer = new MutationObserver(() => {
      const input = panel.querySelector('.canvas-editor textarea');
      if (!input) return;
      observer.disconnect();
      resolve(input === panel.ownerDocument.activeElement);
    });
    observer.observe(panel, { childList: true, subtree: true });
  }) }));
  await editMode.press('Enter');
  assert.ok(await editCommit.evaluate(committed => committed.ready), 'The editor receives focus as soon as edit mode mounts.');
  await editCommit.dispose();
  await canvasTabs.getByRole('button', { name: longDraftName, exact: true }).press('Enter');
  assert.equal(await canvasFilename.inputValue(), longDraftName);
  assert.match(await editor.inputValue(), /并排编辑时保留会话/);
  assert.ok(await narrowNamingToolbar(132), 'The filename and all new Canvas controls fit in one narrow row.');
  await canvasFilename.fill('验收文稿.md');
  await editor.press('Control+Home');
  await editor.press('Shift+ArrowRight');
  const sourceSelection = await editor.evaluate(element => [element.selectionStart, element.selectionEnd]);
  assert.deepEqual(sourceSelection, [0, 1]);
  await previewMode.press('Enter');
  await preview.getByRole('heading', { name: '工作区画布', exact: true }).waitFor();
  assert.equal(await previewMode.getAttribute('aria-pressed'), 'true');
  await editMode.press('Enter');
  await page.waitForFunction(() => document.activeElement.matches('.canvas-editor textarea'));
  assert.deepEqual(await editor.evaluate(element => [element.selectionStart, element.selectionEnd]), sourceSelection);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas-narrow-toolbar.png') });
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, standardPaneWidth);
  await editor.fill([
    '# 工作区画布', '',
    '并排编辑时保留会话。在 **右侧画布** 预览 Markdown，再打开保存后的文件检查同一份排版。', '',
    '## 验收项', '',
    '- 检查标题和正文间距',
    '  - 核对嵌套列表的缩进',
    '- 按 `Ctrl+S` 保存', '',
    '### 平台记录', '',
    '| 平台 | 场景 |', '| --- | --- |', '| Windows | 并排编辑 |', '| EL8 | 文件预览 |', '',
    '| 平台 | 场景 | 样本数 | 平均耗时 | 最长耗时 |', '| --- | --- | ---: | ---: | ---: |',
    '| Windows | 并排编辑 | 12 | 24 ms | 31 ms |', '| EL8 | 文件预览 | 12 | 21 ms | 28 ms |', '',
  ].join('\n'));
  await preview.getByRole('button', { name: '展开预览', exact: true }).click();
  await page.locator('.workspace-area[data-preview-overlay]').waitFor();
  const sourceColumn = await editor.evaluate(element => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    const left = bounds.left + parseFloat(style.paddingLeft);
    const right = bounds.right - parseFloat(style.paddingRight);
    return { left, right };
  });
  const sourceType = await editorType();
  await previewMode.click();
  const renderedCanvas = preview.getByRole('region', { name: '画布预览', exact: true }).locator('.canvas-rendered');
  await renderedCanvas.getByRole('heading', { name: '工作区画布', exact: true }).waitFor();
  assert.ok(await renderedCanvas.locator('.prose').evaluate((prose, source) => {
    const { fontFamily, fontSize, lineHeight } = getComputedStyle(prose);
    return fontFamily === source.fontFamily && fontSize === source.fontSize && lineHeight === source.lineHeight;
  }, sourceType), 'The Markdown editor and preview share body typography.');
  assert.ok(await renderedCanvas.locator('.prose').evaluate((prose, source) => {
    const { left, right, width } = prose.getBoundingClientRect();
    return width === 736 && Math.abs(left - source.left) <= 1 && Math.abs(right - source.right) <= 1;
  }, sourceColumn), 'The expanded editor and Markdown preview share the same reading column.');
  await preview.getByRole('button', { name: '恢复并排', exact: true }).click();
  await page.locator('.workspace-area:not([data-preview-overlay])').waitFor();
  const readingLayout = view => view.evaluate(element => {
    const frame = element.getBoundingClientRect();
    return Object.fromEntries(['.prose', 'h1', 'h2', 'h3', 'p', 'strong', 'ul ul li', '.table-scroll'].map(selector => {
      const node = element.querySelector(selector);
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return [selector, { x: box.x - frame.x, y: box.y - frame.y, width: box.width, height: box.height,
        size: style.fontSize, leading: style.lineHeight, weight: style.fontWeight }];
    }));
  });
  const canvasLayout = await readingLayout(renderedCanvas);
  const headingScale = ({ h1, h2, h3 }) => [h1.size, h2.size, h3.size];
  assert.deepEqual(headingScale(canvasLayout), ['15px', '13px', '12px'], 'Markdown headings have distinct visual levels.');
  const tableLayout = view => view.evaluate(element => {
    const prose = element.querySelector('.prose');
    return [...prose.querySelectorAll('.table-scroll')].map(scroll => {
      const row = scroll.querySelector('tbody tr');
      const header = getComputedStyle(scroll.querySelector('th'));
      const lastCell = getComputedStyle(row.lastElementChild);
      const table = getComputedStyle(scroll);
      return {
        compact: scroll.clientWidth < prose.clientWidth,
        border: table.borderBlockStartWidth,
        headerBackground: header.backgroundColor,
        headerRule: header.borderBlockEndWidth,
        leadingPadding: lastCell.paddingInlineStart,
        numberSpacing: lastCell.fontVariantNumeric,
        valueAlignment: lastCell.textAlign,
      };
    });
  });
  const plainTable = {
    border: '0px', headerBackground: 'rgba(0, 0, 0, 0)', headerRule: '1px', leadingPadding: '0px',
    numberSpacing: 'tabular-nums',
  };
  const canvasTables = await tableLayout(renderedCanvas);
  assert.deepEqual(canvasTables, [
    { ...plainTable, compact: true, valueAlignment: 'left' },
    { ...plainTable, compact: false, valueAlignment: 'right' },
  ]);
  if (screenshot) {
    await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas-reading.png') });
    const oldTables = await page.addStyleTag({ content: `
      .canvas-rendered > .prose .table-scroll {
        inline-size: auto; margin-block: 10px; background: var(--surface);
        border: 1px solid var(--line); border-radius: 8px; font-variant-numeric: normal;
        scrollbar-width: auto; scrollbar-color: auto;
      }
      .canvas-rendered > .prose th { background: var(--selected); border-block-end-color: var(--line); }
      .canvas-rendered > .prose th, .canvas-rendered > .prose td { padding: 6px 10px; }
      .canvas-rendered > .prose :is(th, td):last-child { padding-inline-end: 10px; }
    ` });
    try {
      await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-canvas-reading-before.png') });
    } finally {
      await oldTables.evaluate(element => element.remove());
    }
  }
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const narrowCanvas = await readingLayout(renderedCanvas);
  assert.deepEqual(headingScale(narrowCanvas), headingScale(canvasLayout), 'The heading hierarchy survives a narrow preview.');
  const listIndent = layout => layout['ul ul li'].x - layout['.prose'].x;
  let readingInset = narrowCanvas['.prose'].x;
  assert.ok(readingInset >= 10 && readingInset <= 10.2 && listIndent(narrowCanvas) === listIndent(canvasLayout),
    'The narrow Markdown Canvas uses the compact gutter and keeps the nested list indentation.');
  for (const width of [276, 300, 324]) {
    await grip.press('ArrowLeft');
    await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, width);
    const inset = (await readingLayout(renderedCanvas))['.prose'].x;
    assert.ok(inset > readingInset && inset - readingInset <= 1.1, `The reading gutter grows smoothly at ${width}px.`);
    readingInset = inset;
  }
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const checkNarrowMarkdownTable = async reader => {
    const scroll = reader.locator('.table-scroll').last();
    const labelPositions = await scroll.evaluate(element => {
      if (element.scrollWidth <= element.clientWidth || element.clientWidth !== element.closest('.prose').clientWidth) return [];
      return [...element.querySelectorAll('tr > :first-child')].map(cell => cell.getBoundingClientRect().left);
    });
    assert.equal(labelPositions.length, 3, 'The wide table scrolls inside the narrow text column.');
    await scroll.press('ArrowRight');
    const target = await scroll.elementHandle();
    try { await page.waitForFunction(element => element.scrollLeft > 0, target); }
    finally { await target.dispose(); }
    assert.ok(await scroll.evaluate(async (element, before) => {
      element.scrollTo({ left: element.scrollWidth, behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const labels = [...element.querySelectorAll('tr > :first-child')];
      const last = element.querySelector('thead th:last-child').getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(labels[0]);
      return labels.every((cell, index) => Math.abs(cell.getBoundingClientRect().left - before[index]) <= 1) &&
        last.left >= labels[0].getBoundingClientRect().right && last.right <= bounds.right + 1 &&
        style.boxShadow !== 'none' && style.backgroundColor === getComputedStyle(element.closest('.preview')).backgroundColor;
    }, labelPositions), 'Row labels remain readable beside the last data column.');
  };
  await checkNarrowMarkdownTable(renderedCanvas);
  await captureZoomed('-workspace-canvas-table-pinned');
  if (screenshot) {
    const movingLabels = await page.addStyleTag({ content: `
      .canvas-rendered .table-scroll :is(thead, tbody) > tr > :first-child {
        position: static !important; box-shadow: none !important;
      }
    ` });
    try { await captureZoomed('-workspace-canvas-table-unpinned'); }
    finally { await movingLabels.evaluate(element => element.remove()); }
  }
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, standardPaneWidth);
  await preview.getByRole('button', { name: '保存', exact: true }).click();
  await preview.getByRole('status').getByText('已保存', { exact: true }).waitFor();
  await sidebar.getByRole('button', { name: '验收文稿.md', exact: true }).waitFor();
  assert.match(await readFile(join(workspace, '验收文稿.md'), 'utf8'), /^# 工作区画布/);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  await editor.fill(edited + '// canvas\n');
  const external = '// externally changed\r\n';
  await writeFile(join(workspace, 'runner.js'), external);
  await editor.press('Control+s');
  const saveAlert = preview.getByRole('alert');
  await saveAlert.filter({ hasText: /^文件已被外部修改。请保留画布草稿并另存副本。$/ }).waitFor();
  assert.equal(await readFile(join(workspace, 'runner.js'), 'utf8'), external);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth - width / 1.25) <= 2, standardWidth);
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).press('Enter');
  const continuation = preview.getByRole('button', { name: '继续编辑', exact: true });
  await continuation.waitFor();
  assert.ok(await continuation.evaluate(keep => {
    const prompt = keep.closest('.canvas-confirm');
    const discard = prompt.querySelector('button:last-of-type');
    const first = keep.getBoundingClientRect();
    const second = discard.getBoundingClientRect();
    const panel = prompt.getBoundingClientRect();
    return keep === document.activeElement && Math.abs(first.top - second.top) < 1 &&
      first.right < second.left && first.left >= panel.left && second.right <= panel.right;
  }), 'Keep editing and discard stay together at 125% zoom, with focus on the safe action.');
  await captureZoomed('-workspace-canvas-close-confirmation-125');
  await page.keyboard.press('Escape');
  await continuation.waitFor({ state: 'detached' });
  assert.ok(await editor.evaluate(element => element === document.activeElement));
  assert.equal(await editor.inputValue(), edited + '// canvas\n');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => Math.abs(innerWidth - width) <= 2, standardWidth);
  const copyDraft = preview.getByRole('button', { name: '另存副本', exact: true });
  await editor.press('Control+Home');
  await editor.press('Shift+End');
  const copySelection = await editor.evaluate(element => [element.selectionStart, element.selectionEnd]);
  assert.ok(copySelection[1] > copySelection[0], 'Select part of the draft before opening the copy field.');
  await copyDraft.press('Enter');
  await canvasFilename.waitFor();
  assert.ok(await canvasFilename.evaluate(element =>
    element === document.activeElement && element.selectionStart === 0 && element.selectionEnd === element.value.length),
  'Opening the copy field focuses it with the proposed name selected.');
  await captureZoomed('-workspace-canvas-copy-focus');
  await canvasFilename.press('Escape');
  await canvasFilename.waitFor({ state: 'detached' });
  assert.ok(await copyDraft.evaluate(element => element === document.activeElement),
    'Escape cancels only naming and returns focus to the copy action.');
  assert.equal(await continuation.count(), 0, 'Canceling the copy never opens the draft discard confirmation.');
  assert.equal(await editor.inputValue(), edited + '// canvas\n');
  await copyDraft.press('Enter');
  assert.ok(await narrowNamingToolbar(130, false), 'The narrow copy prompt fits the filename and both labeled rows.');
  await canvasFilename.fill('release-check.js');
  await canvasFilename.press('Enter');
  await saveAlert.filter({ hasText: /^同名文件已存在，请换一个文件名。$/ }).waitFor();
  assert.equal(await readFile(join(workspace, 'release-check.js'), 'utf8'), longCode.replaceAll('\n', '\r\n'));
  assert.equal(await canvasFilename.inputValue(), 'release-check.js');
  assert.ok(await canvasFilename.evaluate(element => element === document.activeElement),
    'A name conflict leaves the copy field focused for the next attempt.');
  await canvasFilename.fill('runner-copy.js');
  await canvasFilename.press('Enter');
  await preview.getByRole('status').getByText('已保存', { exact: true }).waitFor();
  assert.equal(await canvasFilename.count(), 0);
  assert.deepEqual(await editor.evaluate(element =>
    [element === document.activeElement, element.selectionStart, element.selectionEnd]), [true, ...copySelection],
  'Finishing the copy by keyboard resumes editing with the previous draft selection.');
  assert.match(await readFile(join(workspace, 'runner-copy.js'), 'utf8'), /\/\/ canvas\r\n$/);
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, standardPaneWidth);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  await preview.waitFor({ state: 'detached' });
  await open('验收文稿.md');
  const fileReading = preview.locator('.preview-content[data-kind="markdown"]');
  await fileReading.getByRole('heading', { name: '工作区画布', exact: true }).waitFor();
  assert.deepEqual(await readingLayout(fileReading), canvasLayout,
    'Opening the same document from Files preserves the preview column, typography and list indentation.');
  assert.deepEqual(await tableLayout(fileReading), canvasTables, 'The file reader and Canvas use the same table layout.');
  assert.equal(await preview.locator('header > .file-type-icon').getAttribute('data-file-type'), 'markdown');
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-workspace-file-reading.png') });
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await checkNarrowMarkdownTable(fileReading);
  await captureZoomed('-workspace-file-table-pinned');
  await grip.dblclick();
  await page.waitForFunction(width => document.querySelector('#file-preview').offsetWidth === width, standardPaneWidth);
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
  await preview.waitFor({ state: 'detached' });

  await open(deliveryFolder);
  await open('Windows');
  await open(sharedName);
  const platformHeading = platform => preview.getByRole('heading', { name: `${platform} 发布清单`, exact: true });
  await platformHeading('Windows').waitFor();
  await pin.press('Enter');
  assert.equal(await canvasTabs.getByRole('button', { name: sharedName, exact: true }).count(), 1);
  const parentFolder = sidebar.getByRole('button', { name: '上一级', exact: true });
  await parentFolder.press('Enter');
  await open('EL8');
  await open(sharedName);
  await platformHeading('EL8').waitFor();
  assert.equal(await canvasTabs.locator('[aria-current="true"] .canvas-tab-directory').textContent(), 'EL8');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await page.waitForFunction(width => Math.abs(innerWidth * 1.25 - width) <= 2, windowWidth);
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const transientTab = canvasTabs.locator('[aria-current="true"]');
  await page.waitForFunction(tab => {
    const bounds = tab.getBoundingClientRect();
    const strip = tab.parentElement.getBoundingClientRect();
    return bounds.left >= strip.left - 1 && bounds.right <= strip.right + 1;
  }, await transientTab.elementHandle());
  const crowdedHeader = await transientTab.evaluate(tab => {
    const header = tab.closest('.preview-tab-header');
    const name = tab.querySelector('.file-reference-name');
    const directory = tab.querySelector('.canvas-tab-directory');
    const filenameFits = [...name.children].every(part => part.scrollWidth <= part.clientWidth + 1);
    const tabBottom = tab.getBoundingClientRect().bottom;
    const actions = [...header.querySelectorAll('.preview-actions > button')];
    return {
      label: name.textContent,
      complete: filenameFits && directory.scrollWidth === directory.clientWidth,
      count: actions.length,
      lower: actions.every(action => action.getBoundingClientRect().top >= tabBottom),
      reachable: actions.every(action => {
        const { x, y, width, height } = action.getBoundingClientRect();
        return width >= 24 && height >= 24 && action.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    };
  });
  assert.deepEqual(crowdedHeader, { label: sharedName, complete: true, count: 5, lower: true, reachable: true });
  await captureZoomed('-matching-preview-pending-pin-125');
  await pin.press('Enter');
  const matchingTab = (container, platform) => container.getByRole('button', {
    name: `${sharedName} · ${deliveryFolder}/${platform}`, exact: true,
  });
  const pinnedTab = matchingTab(canvasTabs, 'EL8');
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  assert.equal(await pinnedTab.getAttribute('aria-pressed'), 'true');
  await page.waitForFunction(tab => {
    const bounds = tab.getBoundingClientRect();
    const strip = tab.parentElement.getBoundingClientRect();
    return bounds.left >= strip.left - 1 && bounds.right <= strip.right + 1;
  }, await pinnedTab.elementHandle());
  const tabDirectory = pinnedTab.locator('.canvas-tab-directory');
  assert.equal(await tabDirectory.textContent(), 'EL8');
  assert.ok(await tabDirectory.evaluate(directory => {
    const tab = directory.closest('button');
    const name = tab.querySelector('.file-reference-name');
    return directory.scrollWidth === directory.clientWidth && tab.getBoundingClientRect().height <= 26 &&
      directory.getBoundingClientRect().right <= name.getBoundingClientRect().left;
  }), 'The distinguishing directory fits before the filename without adding a header row.');
  const matchingHeader = () => pinnedTab.evaluate(tab => {
    const name = tab.querySelector('.file-reference-name');
    const label = document.createRange();
    label.selectNodeContents(name);
    const bounds = name.getBoundingClientRect();
    const header = tab.closest('.preview-tab-header');
    const frame = header.getBoundingClientRect();
    const controls = [...header.querySelectorAll('.canvas-tab-switch, .preview-actions button')];
    return {
      complete: label.getBoundingClientRect().right <= bounds.right + 1 &&
        [...name.children].every(part => part.scrollWidth <= part.clientWidth + 1),
      available: bounds.width,
      actions: controls.length,
      reachable: controls.every(button => {
        const { left, right, top, width, height } = button.getBoundingClientRect();
        return width >= 24 && height >= 24 && left >= frame.left && right <= frame.right &&
          button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      }),
    };
  });
  const compactMatchingHeader = await matchingHeader();
  assert.ok(compactMatchingHeader.complete && compactMatchingHeader.actions === 5 && compactMatchingHeader.reachable,
    `The active file name fits beside its directory and all five controls: ${JSON.stringify(compactMatchingHeader)}`);
  await captureZoomed('-matching-preview-header-125');
  if (screenshot) {
    const previousHeader = await page.addStyleTag({ content: `
      .preview > .preview-tab-header { gap: 5px; padding-inline: 8px; }
      .preview > .preview-tab-header .preview-actions { gap: 2px; }
      .preview > .preview-tab-header .preview-actions .icon-button { width: 26px; }
    ` });
    try {
      const original = await matchingHeader();
      await captureZoomed('-matching-preview-header-before-125');
      assert.ok(compactMatchingHeader.available > original.available && !original.complete,
        `The previous spacing truncates the selected filename: ${JSON.stringify({ original, compactMatchingHeader })}`);
    } finally {
      await previousHeader.evaluate(element => element.remove());
    }
  }
  await tabSwitch.press('Enter');
  await tabPicker.waitFor();
  const windowsTab = matchingTab(tabPicker, 'Windows');
  const el8Tab = matchingTab(tabPicker, 'EL8');
  for (const [button, platform] of [[windowsTab, 'Windows'], [el8Tab, 'EL8']]) {
    assert.equal(await button.locator('.canvas-tab-name').textContent(), sharedName);
    assert.equal(await button.locator('.canvas-tab-directory').textContent(), `${deliveryFolder}/${platform}`);
    assert.ok(await button.evaluate(row => {
      const name = row.querySelector('.canvas-tab-name').getBoundingClientRect();
      const directory = row.querySelector('.canvas-tab-directory').getBoundingClientRect();
      return directory.top >= name.bottom && Math.abs(directory.left - name.left) <= 1 &&
        directory.bottom <= row.getBoundingClientRect().bottom;
    }), 'The tab picker keeps the location below its filename.');
  }
  if (screenshot) {
    const hideLocations = await page.addStyleTag({ content: '.canvas-tab-directory { display: none; }' });
    try { await captureZoomed('-matching-preview-tabs-before-125'); }
    finally { await hideLocations.evaluate(element => element.remove()); }
  }
  await captureZoomed('-matching-preview-tabs-125');
  await page.waitForFunction(() => document.activeElement.matches('.canvas-tab-picker [aria-pressed="true"]'));
  await page.keyboard.press('Shift+Tab');
  assert.ok(await windowsTab.evaluate(tab => tab === document.activeElement));
  await page.keyboard.press('Enter');
  await tabPicker.waitFor({ state: 'hidden' });
  await platformHeading('Windows').waitFor();
  await preview.getByRole('button', { name: '新建画布', exact: true }).click();
  await editor.waitFor();
  await matchingTab(canvasTabs, 'Windows').press('Enter');
  await platformHeading('Windows').waitFor();
  const paneWidths = () => preview.evaluate(pane => [pane.clientWidth, pane.previousElementSibling.clientWidth]);
  const widthsBeforeClose = await paneWidths();
  const holdEl8Preview = staleReply => app.evaluate(({ BrowserWindow, ipcMain }, { cwd, path, staleReply }) => {
    const { ipc } = BrowserWindow.getAllWindows()[0].webContents;
    const channel = 'span:request';
    const forward = ipcMain._invokeHandlers.get(channel);
    if (!forward) throw new Error('The workbench request handler is unavailable');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    ipc.handle(channel, async (event, method, params) => {
      if (method === 'files.preview' && params?.cwd === cwd && params.path === path) {
        await gate;
        if (staleReply) return { kind: 'text', data: '过时的 EL8 预览' };
      }
      return forward(event, method, params);
    });
    globalThis.spanReleaseCanvasFile = () => {
      ipc.removeHandler(channel);
      release();
      delete globalThis.spanReleaseCanvasFile;
    };
  }, { cwd: workspace, path: `${deliveryFolder}/EL8/${sharedName}`, staleReply });
  const releaseEl8Preview = () => app.evaluate(() => globalThis.spanReleaseCanvasFile());
  const waitingTab = matchingTab(canvasTabs, 'EL8');
  const currentTab = matchingTab(canvasTabs, 'Windows');
  const currentHeading = await platformHeading('Windows').elementHandle();
  await holdEl8Preview(true);
  try {
    await waitingTab.press('Enter');
    const pendingIcon = waitingTab.locator('.file-preview-opening');
    await pendingIcon.waitFor();
    assert.equal(await waitingTab.getAttribute('aria-busy'), 'true');
    assert.equal(await currentTab.getAttribute('aria-pressed'), 'true');
    await captureZoomed('-workspace-canvas-tab-opening-125');
    await currentTab.press('Enter');
    await pendingIcon.waitFor({ state: 'detached' });
    assert.equal(await waitingTab.getAttribute('aria-busy'), null);
  } finally {
    await releaseEl8Preview();
  }
  await page.evaluate(async cwd => {
    await window.span.request('files.list', { cwd, path: '' });
    await new Promise(requestAnimationFrame);
  }, workspace);
  assert.ok(await currentHeading.evaluate(heading => heading.isConnected),
    'A late reply must not replace the existing preview after the current tab is selected again.');
  await currentHeading.dispose();
  assert.ok(await currentTab.evaluate(tab => tab === document.activeElement), 'Reselecting the active tab keeps keyboard focus on it.');
  assert.equal(await currentTab.getAttribute('aria-pressed'), 'true');
  console.log('Verified a pending tab shows progress and its late reply is ignored when the current tab is reselected.');

  await holdEl8Preview(false);
  try {
    await preview.getByRole('button', { name: '关闭预览', exact: true }).press('Enter');
    await preview.getByText('正在打开文件…', { exact: true }).waitFor();
    assert.equal(await canvasTabs.getByRole('button', { name: sharedName, exact: true }).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await paneWidths(), widthsBeforeClose, 'Closing a tab must keep both panes at their current widths while the adjacent file loads.');
    await captureZoomed('-workspace-canvas-close-loading-125');
    const opening = await preview.getByText('正在打开文件…', { exact: true }).elementHandle();
    await sidebarTools.getByRole('button', { name: '会话', exact: true }).press('Enter');
    await fileList.waitFor({ state: 'detached' });
    await sidebarTools.getByRole('button', { name: '文件', exact: true }).press('Enter');
    await parentFolder.press('Enter');
    await open('EL8');
    await page.waitForFunction(() => document.activeElement.matches('.file-directory') && document.activeElement.textContent === 'EL8');
    assert.ok(await opening.evaluate(node => node.isConnected),
      'A pinned preview continues loading across sidebar tab and folder navigation.');
    await opening.dispose();
    assert.deepEqual(await paneWidths(), widthsBeforeClose);
    await captureZoomed('-workspace-canvas-nav-during-load-125');
  } finally {
    await releaseEl8Preview();
  }
  await platformHeading('EL8').waitFor();
  assert.ok(await sidebar.locator('.file-directory').evaluate(label => label === document.activeElement),
    'A completed pinned preview leaves keyboard focus with the directory the user selected.');
  assert.deepEqual(await paneWidths(), widthsBeforeClose);
  assert.equal(await canvasTabs.getByRole('button', { name: sharedName, exact: true }).count(), 1);
  await grip.dblclick();
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
  await editor.waitFor();
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  await preview.waitFor({ state: 'detached' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  await page.waitForFunction(width => innerWidth === width, windowWidth);
  const parentWithManyFolders = '多级目录验收';
  const subfolders = Array.from({ length: 52 }, (_, index) => `归档-${String(index).padStart(2, '0')}`);
  await Promise.all(subfolders.map(folder => mkdir(join(workspace, parentWithManyFolders, folder), { recursive: true })));
  await parentFolder.press('Enter');
  await parentFolder.press('Enter');
  await sidebar.getByRole('button', { name: deliveryFolder, exact: true }).waitFor();

  await open(parentWithManyFolders);
  await sidebar.getByRole('button', { name: subfolders[0], exact: true }).press('End');
  const focusedFolder = sidebar.locator('.file-list button:focus');
  await page.waitForFunction(name => document.activeElement.getAttribute('aria-label') === name, subfolders.at(-1));
  for (let step = 0; step < 3; step++) await page.keyboard.press('ArrowUp');
  const folderToRestore = subfolders.at(-4);
  await page.waitForFunction(name => document.activeElement.getAttribute('aria-label') === name, folderToRestore);
  const folderPosition = (folder = focusedFolder) => folder.evaluate(button => {
    const list = button.closest('.file-list');
    return { top: list.scrollTop, inset: button.offsetTop - list.scrollTop };
  });
  const openingPosition = await folderPosition();
  assert.ok(openingPosition.top > 320, 'The folder starts well below the top of the virtualized list.');
  await focusedFolder.press('Enter');
  await page.waitForFunction(name => document.querySelector('.file-directory')?.textContent === name, folderToRestore);
  await parentFolder.press('Enter');
  await page.waitForFunction(name => document.activeElement.getAttribute('aria-label') === name, folderToRestore);
  assert.deepEqual(await folderPosition(), openingPosition, 'Returning to the parent preserves the folder position and focus.');
  await captureZoomed('-workspace-folder-return');

  const fileFolder = sidebar.getByRole('button', { name: folderToRestore, exact: true });
  await sidebarTools.getByRole('button', { name: '会话', exact: true }).press('Enter');
  await fileList.waitFor({ state: 'detached' });
  await sidebarTools.getByRole('button', { name: '文件', exact: true }).press('Enter');
  assert.deepEqual(await folderPosition(fileFolder), openingPosition, 'Returning from conversations restores the file list position.');

  await page.getByRole('button', { name: '收起侧栏', exact: true }).press('Enter');
  await fileList.waitFor({ state: 'detached' });
  await mkdir(join(workspace, parentWithManyFolders, '00-新增归档'));
  await page.getByRole('button', { name: '展开侧栏', exact: true }).press('Enter');
  await page.waitForFunction(count => Number(document.querySelector('.file-list')?.dataset.items) === count, subfolders.length + 1);
  const refreshedPosition = await folderPosition(fileFolder);
  assert.ok(refreshedPosition.top > openingPosition.top && refreshedPosition.inset === openingPosition.inset,
    'Expanding the sidebar refreshes the directory and keeps the same folder at the same screen position.');

  await parentFolder.press('Enter');
  await page.waitForFunction(name => document.activeElement.getAttribute('aria-label') === name, parentWithManyFolders);

  const wideSize = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const size = window.getContentSize();
    window.setContentSize(740, 520);
    window.webContents.setZoomFactor(1.25);
    return size;
  });
  await page.locator('.workspace-area[data-preview-overlay]').waitFor();
  const wordArticle = page.locator('#file-preview .word-preview');
  const wordTitle = wordArticle.getByText('画布文档验收', { exact: true });
  let workerStarts = 0;
  const observeOfficeWorker = () => { workerStarts++; };
  page.on('worker', observeOfficeWorker);
  try {
    await open('说明.docx');
    await wordTitle.waitFor();
    assert.equal(workerStarts, 1, 'Opening Word begins one parser worker.');
    await page.getByRole('button', { name: '返回会话', exact: true }).press('Enter');
    await wordArticle.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '继续预览', exact: true }).press('Enter');
    await wordTitle.waitFor();
    assert.equal(workerStarts, 1, 'Returning to the same Word preview reuses its parsed text.');
    assert.ok(await wordArticle.evaluate(article => article.parentElement === document.activeElement));
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
    await open('说明.docx');
    await wordTitle.waitFor();
    assert.equal(workerStarts, 2, 'Reopening from the filesystem reads and parses the current file.');
    await preview.getByRole('button', { name: '关闭预览', exact: true }).click();

    async function checkWorkbookResume(name, expectedNewWorkers) {
      const before = workerStarts;
      await open(name);
      await sheetPicker.waitFor();
      assert.equal(workerStarts, before + 1, 'Opening a workbook starts one Excel parser.');
      await sheetPicker.selectOption('1');
      const cell = preview.getByRole('cell', { name: '第二张工作表', exact: true });
      await cell.waitFor();
      await page.getByRole('button', { name: '返回会话', exact: true }).press('Enter');
      await sheetPicker.waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '继续预览', exact: true }).press('Enter');
      await cell.waitFor();
      assert.equal(await sheetPicker.inputValue(), '1', 'Returning to a workbook restores the selected sheet.');
      assert.equal(workerStarts, before + 1 + expectedNewWorkers,
        'Only the workbook with large decoded text needs to be parsed again.');
      await preview.getByRole('button', { name: '关闭预览', exact: true }).click();
    }
    await checkWorkbookResume('数据.xlsx', 0);
    await checkWorkbookResume('长文本数据.xlsx', 1);
  } finally {
    page.off('worker', observeOfficeWorker);
  }
  await open('workspace-history.js');
  await wrap.press('Enter');
  const sourceLine = source.locator('[data-line="240"]');
  const highlightedSource = preview.locator('.code-file[data-wrap][data-syntax-highlighted]');
  await highlightedSource.waitFor();
  const positionSourceLine = () => scrollToPreviewBlock(sourceLine);
  await positionSourceLine();
  await page.waitForFunction(() => {
    const band = CSS.highlights.get('span-code-keyword');
    const line = document.querySelector('#file-preview [data-line="240"] span');
    if (!line || !band || band.size >= 300) return false;
    return [...band].some(range => range.startContainer === line.firstChild) &&
      [...band].every(range => Number(range.startContainer.parentElement.parentElement.dataset.line) > 1);
  });
  const parkedWidth = await codeReader.evaluate(reader => reader.clientWidth);
  const elements = await source.evaluate(code => code.querySelectorAll('*').length);
  assert.equal(elements, 1100, 'Wrapped syntax retains one row and one text wrapper per line.');
  assert.equal(await readingLine(), 240);
  const originalLine = await sourceLine.elementHandle();
  try {
    await page.getByRole('button', { name: '返回会话', exact: true }).press('Enter');
    await page.locator('#file-preview[hidden] .preview-content > .code-file').waitFor({ state: 'attached' });
    await page.waitForFunction(() => !CSS.highlights.has('span-code-keyword'));
    await delay(5500);
    assert.ok(await originalLine.evaluate(element => element.isConnected));
    await app.evaluate(({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setZoomFactor(1);
      window.setContentSize(...size);
    }, wideSize);
    await page.locator('.workspace-area:not([data-preview-overlay])').waitFor();
    await page.getByRole('button', { name: '继续预览', exact: true }).press('Enter');
    assert.ok(await sourceLine.evaluate((element, prior) => element === prior, originalLine));
    await page.waitForFunction(() => {
      const line = document.querySelector('#file-preview [data-line="240"] span');
      return line && [...(CSS.highlights.get('span-code-keyword') ?? [])]
        .some(range => range.startContainer === line.firstChild);
    });
  } finally {
    await originalLine.dispose();
  }
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  const resumed = await codeReader.evaluate(element => ({ focused: element === document.activeElement, width: element.clientWidth }));
  assert.ok(resumed.focused && resumed.width !== parkedWidth);
  assert.equal(await readingLine(), 240, 'Resuming at a different width preserves the first visible source line.');
  console.log(`Reused ${elements} highlighted preview elements and restored the source line at a different pane width.`);

  const codeReadingOffset = () => sourceLine.evaluate(row => {
    const reader = row.closest('.canvas-rendered, .preview-content');
    return row.getBoundingClientRect().top - reader.getBoundingClientRect().top;
  });
  async function expectCodeReadingPosition(expectedOffset) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await readingLine(), 240, 'Resizing the preview keeps the first visible source line.');
    const offset = await codeReadingOffset();
    assert.ok(Math.abs(offset - expectedOffset) <= 1, `Resizing keeps the line offset: ${expectedOffset} → ${offset}`);
  }
  async function narrowCodePane(expectedOffset) {
    await grip.press('Home');
    const reached = await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
    await reached.dispose();
    await expectCodeReadingPosition(expectedOffset);
  }
  async function measureNativeResize(kind, anchor, expectedFirst, plainSource = false) {
    const positionAnchor = () => plainSource ? plainSourceFrame(anchor, true) : scrollToPreviewBlock(anchor);
    const viewport = await app.evaluate(({ BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const original = { bounds: window.getBounds(), size: window.getContentSize() };
      const desktop = screen.getDisplayMatching(original.bounds).workArea;
      const wide = Math.min(1360, desktop.width - 44);
      window.setPosition(desktop.x + 20, desktop.y + 20);
      window.setContentSize(wide, 640);
      window.focus();
      return { original, wide };
    });
    async function waitForViewport(width) {
      const settled = await page.waitForFunction(width => {
        if (innerWidth !== width) return false;
        const pane = document.querySelector('.workspace-area:not([data-preview-overlay]) #file-preview');
        // The separator publishes its width after restoring the reader for that layout.
        return pane?.querySelector('.preview-grip')?.getAttribute('aria-valuenow') === String(pane?.offsetWidth);
      }, width, { timeout: 8000 });
      await settled.dispose();
    }

    async function readFrame(stage, started) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const dimensions = plainSource ? await plainSourceFrame(anchor) : await anchor.evaluate(block => {
        const reader = block.closest('.canvas-rendered, .preview-content');
        const viewportTop = reader.getBoundingClientRect().top;
        const blocks = Array.from(block.parentElement.children);
        const firstIndex = blocks.findIndex(item => item.getBoundingClientRect().bottom > viewportTop);
        const first = blocks[firstIndex];
        return { viewportWidth: innerWidth, readerWidth: reader.clientWidth, blockHeight: block.offsetHeight,
          scrollTop: reader.scrollTop, scrollHeight: reader.scrollHeight, firstIndex,
          firstBlock: first?.hasAttribute('data-line') ? Number(first.dataset.line) : first?.textContent,
          offset: block.getBoundingClientRect().top - viewportTop };
      });
      if (screenshot && stage) {
        await captureWindowDesktop(app, screenshot.replace(/\.png$/, `-native-${kind}-${stage}.png`));
      }
      return { stage, ...dimensions, capturedMs: screenshot && started ? Date.now() - started : undefined };
    }

    async function resize(distance, stage) {
      const target = await page.evaluate(distance => innerWidth + distance, distance);
      const started = Date.now();
      const [geometry, movement] = await Promise.all([
        page.waitForFunction(target => Math.abs(innerWidth - target) <= 4 && Date.now(), target, { timeout: 8000 }),
        dragWindowEdge(app, distance),
      ]);
      const reachedAt = await geometry.jsonValue();
      await geometry.dispose();
      return { ...await readFrame(stage, started), geometryMs: reachedAt - started, ...movement };
    }

    try {
      await waitForViewport(viewport.wide);
      await positionAnchor();
      const before = await readFrame('before');
      assert.equal(before.firstBlock, expectedFirst, `Position the ${kind} reader after the native layout settles.`);
      const distance = await page.locator('.workspace-area').evaluate(workspace => {
        const css = getComputedStyle(workspace);
        const minimum = parseInt(css.getPropertyValue('--preview-min'), 10) +
          parseInt(css.getPropertyValue('--conversation-min'), 10);
        return Math.min(320, workspace.clientWidth - minimum - 8);
      });
      assert.ok(distance > 30, 'The CI desktop must fit two distinct split layout widths.');
      const narrower = await resize(-distance, 'narrower');
      const wider = await resize(distance, 'wider');
      assert.ok(before.readerWidth > narrower.readerWidth && wider.readerWidth > narrower.readerWidth,
        `Both native window drags must resize the visible ${kind} reader.`);
      console.log(`Native preview resize ${kind}: ${JSON.stringify({ before, narrower, wider })}`);
      assert.ok(narrower.scrollHeight > before.scrollHeight,
        `The narrower native window must rewrap the content in the ${kind} reader.`);
      const expectReadingPosition = frame => {
        assert.equal(frame.firstBlock, expectedFirst, `Resizing keeps the first visible ${kind} block.`);
        assert.ok(Math.abs(frame.offset - before.offset) <= 1,
          `Resizing keeps the ${kind} block offset: ${before.offset} → ${frame.offset}`);
      };
      for (const frame of [narrower, wider]) expectReadingPosition(frame);
      // The shorter Word fixture can reach its scroll limit in the fully expanded reader.
      if (kind !== 'word') {
        await preview.getByRole('button', { name: '展开预览', exact: true }).click();
        await grip.waitFor({ state: 'hidden' });
        expectReadingPosition(await readFrame());
        await preview.getByRole('button', { name: '恢复并排', exact: true }).click();
        await grip.waitFor({ state: 'visible' });
        expectReadingPosition(await readFrame());
      }
    } finally {
      await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), viewport.original.bounds);
      await waitForViewport(viewport.original.size[0]);
      await positionAnchor();
    }
  }
  const readOnlyOffset = await codeReadingOffset();
  await verifyReaderScrollMeasurement(preview.locator('.preview-content'));
  await narrowCodePane(readOnlyOffset);
  const bounds = await grip.boundingBox();
  const dividerX = bounds.x + bounds.width / 2;
  const dividerY = bounds.y + bounds.height / 2;
  await page.mouse.move(dividerX, dividerY);
  await page.mouse.down();
  try {
    await page.mouse.move(dividerX - 150, dividerY, { steps: 6 });
    const reached = await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 402);
    await reached.dispose();
    await expectCodeReadingPosition(readOnlyOffset);
  } finally {
    await page.mouse.up();
  }
  await expectCodeReadingPosition(readOnlyOffset);
  await captureZoomed('-code-divider-reading');
  await grip.dblclick();
  await expectCodeReadingPosition(readOnlyOffset);
  await measureNativeResize('code', sourceLine, 240);

  const setCanvasViewport = async narrow => {
    await app.evaluate(({ BrowserWindow }, { narrow, wideSize }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(...(narrow ? [740, 520] : wideSize));
      window.webContents.setZoomFactor(narrow ? 1.25 : 1);
    }, { narrow, wideSize });
    await page.locator(narrow ? '.workspace-area[data-preview-overlay]' : '.workspace-area:not([data-preview-overlay])').waitFor();
  };
  const editInCanvas = preview.getByRole('button', { name: '在画布中编辑', exact: true });
  const showCanvasReader = canvasView.getByRole('button', { name: '预览', exact: true });
  const returnToConversation = page.getByRole('button', { name: '返回会话', exact: true });
  const continuePreview = page.getByRole('button', { name: '继续预览', exact: true });
  const hiddenCanvasReader = page.locator('#file-preview[hidden] .canvas-rendered');
  const resumeCanvas = async marker => {
    const original = await marker.elementHandle();
    try {
      await returnToConversation.press('Enter');
      await hiddenCanvasReader.waitFor({ state: 'attached' });
      // Check after the former five-second eviction delay.
      await delay(5500);
      assert.ok(await original.evaluate(element => element.isConnected), 'The parked Canvas keeps its rendered content.');
      await setCanvasViewport(false);
      await continuePreview.press('Enter');
      assert.ok(await marker.evaluate((element, prior) => element === prior, original));
      assert.ok(await canvasReader.evaluate(reader => reader === document.activeElement));
    } finally {
      await original.dispose();
    }
  };
  await setCanvasViewport(true);
  await positionSourceLine();
  assert.equal(await readingLine(), 240, 'Start the Canvas conversion at the chosen source line in the narrow preview.');
  await editInCanvas.press('Enter');
  await verifyWrappedCodeReuse(page, async () => {
    await showCanvasReader.press('Enter');
    await highlightedSource.waitFor();
    assert.equal(await readingLine(), 240);
  }, () => resumeCanvas(sourceLine));
  assert.equal(await readingLine(), 240, 'Resuming a Canvas preview preserves its first visible source line.');
  const canvasOffset = await codeReadingOffset();
  await narrowCodePane(canvasOffset);
  await grip.dblclick();
  await expectCodeReadingPosition(canvasOffset);
  await verifyReaderScrollMeasurement(canvasReader);
  await measureNativeResize('canvas-code', sourceLine, 240);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();

  const historyFile = 'workspace-history.md';
  const historyHeading = '第 120 条交付记录';
  const firstVisibleBlock = reader => reader.evaluate(element => {
    const viewportTop = element.getBoundingClientRect().top;
    return [...element.querySelector('.prose').children].find(block => block.getBoundingClientRect().bottom > viewportTop)?.textContent;
  });
  const verifyFootnotes = async reader => {
    const reference = reader.locator('a[data-footnote-ref]').nth(1);
    const note = reader.locator('section[data-footnotes] li');
    const initialHash = await page.evaluate(() => location.hash);
    const focusedAndVisible = target => target.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const viewport = element.closest('.canvas-rendered, .preview-content').getBoundingClientRect();
      return element.ownerDocument.activeElement === element && bounds.top < viewport.bottom && bounds.bottom > viewport.top;
    });
    await reference.press('Enter');
    assert.ok(await focusedAndVisible(note), 'Activating a footnote focuses it inside the current reader.');
    await note.getByRole('link', { name: '返回脚注 1 的第 2 处引用', exact: true }).press('Enter');
    assert.ok(await focusedAndVisible(reference), 'The back link focuses the exact reference inside the current reader.');
    assert.equal(await page.evaluate(() => location.hash), initialHash);
  };
  await open(historyFile);
  const pinnedHeading = fileReading.getByRole('heading', { name: historyHeading, exact: true });
  await pinnedHeading.waitFor();
  await verifyFootnotes(fileReading);
  await pin.press('Enter');
  await measureNativeResize('markdown', pinnedHeading, historyHeading);
  const pinnedReaderWidth = await fileReading.evaluate(reader => reader.clientWidth);
  assert.equal(await firstVisibleBlock(fileReading), historyHeading);
  await open('workspace-history.js');
  await source.filter({ hasText: 'recordWorkspaceVerification' }).waitFor();
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  await canvasTabs.getByRole('button', { name: historyFile, exact: true }).press('Enter');
  await pinnedHeading.waitFor();
  assert.notEqual(await fileReading.evaluate(reader => reader.clientWidth), pinnedReaderWidth);
  assert.equal(await firstVisibleBlock(fileReading), historyHeading,
    'A pinned Markdown preview returns to the same heading after switching tabs and resizing the reader.');
  const historyParagraph = pinnedHeading.locator('xpath=following-sibling::p[1]');
  const originalParagraphOffset = await historyParagraph.evaluate(block => {
    const reader = block.closest('.preview-content');
    const top = reader.getBoundingClientRect().top;
    const rect = block.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(block).lineHeight);
    reader.scrollTop += rect.bottom - top - lineHeight / 2;
    return top - block.getBoundingClientRect().top;
  });
  const paragraphText = await historyParagraph.textContent();
  assert.equal(await firstVisibleBlock(fileReading), paragraphText);
  await grip.press('End');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const widenedParagraph = await historyParagraph.evaluate(block => {
    const bounds = block.getBoundingClientRect();
    const top = block.closest('.preview-content').getBoundingClientRect().top;
    return { height: bounds.height, visible: bounds.bottom - top,
      lineHeight: parseFloat(getComputedStyle(block).lineHeight) };
  });
  assert.ok(widenedParagraph.height < originalParagraphOffset, 'The paragraph reflows past the former reading offset.');
  assert.equal(await firstVisibleBlock(fileReading), paragraphText,
    'Widening the preview retains the paragraph under the viewport edge.');
  assert.ok(widenedParagraph.visible >= widenedParagraph.lineHeight - 1, 'The final visual line stays readable.');
  await grip.dblclick();
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();

  await setCanvasViewport(true);
  await open(historyFile);
  await editInCanvas.press('Enter');
  await showCanvasReader.press('Enter');
  const heading = canvasReader.getByRole('heading', { name: historyHeading, exact: true });
  await heading.waitFor();
  await scrollToPreviewBlock(heading);
  assert.equal(await firstVisibleBlock(canvasReader), historyHeading);
  await resumeCanvas(heading);
  assert.equal(await firstVisibleBlock(canvasReader), historyHeading);
  await verifyFootnotes(canvasReader);
  await scrollToPreviewBlock(heading);
  await verifyReaderScrollMeasurement(canvasReader);
  await measureNativeResize('canvas-markdown', heading, historyHeading);
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  await open('说明.docx');
  await wordParagraphAtBookmark.waitFor();
  await grip.press('Home');
  await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
  const wordInset = await wordArticle.evaluate(article => {
    const reader = article.parentElement;
    return article.getBoundingClientRect().left - reader.getBoundingClientRect().left;
  });
  assert.ok(Math.abs(wordInset - narrowCanvas['.prose'].x) <= 0.2,
    'Word and Canvas give narrow prose the same horizontal space.');
  await captureZoomed('-word-reading-gutter');
  if (screenshot) {
    const formerGutter = await page.addStyleTag({ content: '.preview-content[data-kind="docx"] { --preview-gutter: 14px; }' });
    try {
      await captureZoomed('-word-reading-gutter-before');
    } finally {
      await formerGutter.evaluate(style => style.remove());
    }
  }
  await grip.dblclick();
  await measureNativeResize('word', wordParagraphAtBookmark, wordBookmark);
  await preview.getByRole('button', { name: '关闭预览', exact: true }).click();

  function plainSourceFrame(pre, position = false) {
    return pre.evaluate((element, position) => {
      const reader = element.parentElement;
      const viewportTop = reader.getBoundingClientRect().top;
      const node = element.firstChild;
      const offsets = [0, ...Array.from(node.data.matchAll(/\n/g), match => match.index + 1)];
      const range = document.createRange();
      const lineTop = index => {
        range.setStart(node, offsets[index]);
        range.setEnd(node, offsets[index] + 1);
        return range.getBoundingClientRect().top;
      };
      const target = 249;
      if (position) reader.scrollTop += lineTop(target) - viewportTop + 2;
      let first = 0;
      let end = offsets.length;
      while (first + 1 < end) {
        const middle = Math.floor((first + end) / 2);
        if (lineTop(middle) <= viewportTop) first = middle;
        else end = middle;
      }
      return { viewportWidth: innerWidth, readerWidth: reader.clientWidth,
        scrollTop: reader.scrollTop, scrollHeight: reader.scrollHeight, firstBlock: first + 1,
        offset: lineTop(target) - viewportTop, childElements: element.childElementCount };
    }, position);
  }
  function singleCanvasTabGeometry() {
    return canvasTabs.getByRole('button', { name: largeSourceFile, exact: true }).evaluate(tab => {
      const list = tab.parentElement;
      const label = tab.querySelector('.file-reference-name');
      const prefix = label.firstElementChild;
      const extension = document.createRange();
      extension.selectNode(label.lastChild);
      const tabBounds = tab.getBoundingClientRect();
      const listBounds = list.getBoundingClientRect();
      const header = tab.closest('.preview-tab-header');
      const controls = [...header.querySelectorAll('.preview-actions button')];
      return {
        singleTab: list.childElementCount === 1 && tab.getAttribute('aria-pressed') === 'true',
        prefixClipped: prefix.scrollWidth > prefix.clientWidth,
        extensionVisible: label.lastChild.textContent === '.js' && extension.getBoundingClientRect().right <= tabBounds.right,
        fits: list.scrollWidth === list.clientWidth && tabBounds.left >= listBounds.left && tabBounds.right <= listBounds.right,
        controlsAccessible: controls.length >= 3 && controls.every(button => {
          const bounds = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
        }),
      };
    });
  }
  async function measurePlainSource(reader, kind) {
    const pre = reader.locator(':scope > pre:not(.code-file)');
    const read = async (stage, position = false) => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const frame = await plainSourceFrame(pre, position);
      await captureZoomed(`-plain-source-${kind}-${stage}`);
      return frame;
    };
    await grip.press('End');
    const before = await read('before', true);
    if (kind === 'canvas') {
      assert.deepEqual(await singleCanvasTabGeometry(), {
        singleTab: true, prefixClipped: false, extensionVisible: true, fits: true, controlsAccessible: true,
      });
      if (screenshot) {
        const previousWidth = await page.addStyleTag({
          content: '.canvas-tab-list > :only-child { max-inline-size: min(160px, 100%); }',
        });
        try {
          assert.ok((await singleCanvasTabGeometry()).prefixClipped, 'The same filename clipped under the old width cap.');
          await captureZoomed('-single-canvas-tab-width-before');
        } finally {
          await previousWidth.evaluate(element => element.remove());
        }
      }
    }
    await grip.press('Home');
    await page.waitForFunction(() => document.querySelector('#file-preview').offsetWidth === 252);
    const narrower = await read('narrower');
    if (kind === 'canvas') {
      assert.deepEqual(await singleCanvasTabGeometry(), {
        singleTab: true, prefixClipped: true, extensionVisible: true, fits: true, controlsAccessible: true,
      });
    }
    await grip.press('End');
    const restored = await read('restored');
    console.log(`Plain source resize ${kind}: ${JSON.stringify({ before, narrower, restored })}`);
    assert.equal(before.firstBlock, 250);
    assert.equal(before.childElements, 0, 'The large source file stays in the plain-text preview.');
    assert.ok(narrower.readerWidth < before.readerWidth && narrower.scrollHeight > before.scrollHeight);
    assert.equal(restored.readerWidth, before.readerWidth);
    for (const frame of [narrower, restored]) {
      assert.equal(frame.firstBlock, 250, 'Moving the divider keeps the source line in view.');
      assert.ok(Math.abs(frame.offset - before.offset) <= 1, `Moving the divider keeps the offset: ${before.offset} → ${frame.offset}`);
    }
    await grip.dblclick();
    await measureNativeResize(`plain-${kind}`, pre, 250, true);
  }
  await open(largeSourceFile);
  await wrap.press('Enter');
  await measurePlainSource(preview.locator('.preview-content[data-kind="text"]'), 'file');
  await editInCanvas.press('Enter');
  await showCanvasReader.press('Enter');
  await measurePlainSource(canvasReader, 'canvas');
  await preview.getByRole('button', { name: '关闭画布', exact: true }).click();
  console.log('Verified Canvas reuses the same code and Markdown content and restores reading and focus after resizing.');
  console.log('Verified native workspace previews for PDF, DOCX, XLSX and highlighted code, plus editable Canvas tabs, save, and external file conflicts.');
}
