/* jsdom DOM 冒烟：加载真实运行中的演练页（默认 http://127.0.0.1:5000），
 * 验证初始样例自动运行、文件选择/运行、分页、大批次概览图、
 * 文件校验失败后保留上一批结果、以及表单重跑与时序图。
 *
 * 用法（需先 npm install jsdom，或用 NODE_PATH 指向其 node_modules）：
 *   NODE_PATH=/path/to/node_modules node scripts/jsdom_smoke.cjs [baseUrl]
 * 退出码 0 表示全部断言通过（打印 JSDOM_SMOKE_PASS）。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.argv[2] || process.env.SMOKE_BASE || 'http://127.0.0.1:5000';
const FIX = process.env.SMOKE_FIX || path.join(os.tmpdir(), 'camera-drill-smoke-fixtures');

// 自测夹具：与 scripts/generate_batches.py 同形的小批次 + 两类失败文件，
// 每次运行写到系统临时目录，使本脚本不依赖仓库外的手工文件。
function ensureFixtures() {
  fs.mkdirSync(FIX, { recursive: true });
  const writeJson = (name, obj) => fs.writeFileSync(path.join(FIX, name), JSON.stringify(obj));
  const sparse = (perPort) => {
    const frames = [];
    const lengths = [64, 100, 512, 1200, 1500];
    for (let i = 0; i < perPort; i += 1) {
      frames.push({ port: 'A', t_ms: `${10 * i}.000`, length: lengths[i % 5], crc: i % 131 !== 0 });
    }
    for (let i = 0; i < perPort; i += 1) {
      frames.push({ port: 'B', t_ms: `${5 + 10 * i}.000`, length: lengths[(i + 3) % 5], crc: i % 127 !== 0 });
    }
    return { rates: { a: '100', b: '100', e: '100' }, slots: 10000, policy: 'drop_new', frames };
  };
  writeJson('ok_300.json', sparse(150));
  writeJson('ok_600.json', sparse(300));
  writeJson('bad_overlap.json', {
    rates: { a: '100', b: '100', e: '100' }, slots: 4, policy: 'drop_new',
    frames: [
      { port: 'A', t_ms: '0', length: 1500, crc: true },
      { port: 'A', t_ms: '0.05', length: 1500, crc: true },
    ],
  });
  fs.writeFileSync(path.join(FIX, 'bad_json.json'), '{ this is not valid json ,, ');
  fs.copyFileSync(path.join(ROOT, 'sample_data.json'), path.join(FIX, 'sample_data.json'));
}

const failures = [];
function assert(cond, msg) {
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${msg}`);
  if (!cond) failures.push(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 45000) {
  const t0 = Date.now();
  let lastErr;
  while (Date.now() - t0 < timeout) {
    try {
      const v = fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(150);
  }
  throw new Error(`等待超时：${label}${lastErr ? '（' + lastErr.message + '）' : ''}`);
}

function fakeFile(window, filename, content) {
  // 直接给 app.js 所需的最小 File 形态（name + text()），避免依赖 jsdom File 实现
  return {
    name: filename,
    size: Buffer.byteLength(content, 'utf8'),
    type: 'application/json',
    text: async () => content,
  };
}

async function selectFile(window, filename) {
  const content = fs.readFileSync(path.join(FIX, filename), 'utf8');
  const input = window.document.querySelector('#batch-file');
  const f = fakeFile(window, filename, content);
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: { 0: f, length: 1, item: () => f },
  });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  return content;
}

// 选文件后必须等到横幅显示“这一个”文件名（避免读到上一批的旧横幅就点击）
async function selectFileReady(window, filename, cls = 'file-ok') {
  await selectFile(window, filename);
  await waitFor(() => {
    const info = window.document.querySelector('#file-info');
    return info && info.classList.contains(cls) && info.textContent.includes(filename);
  }, `文件横幅就绪 ${filename} [${cls}]`);
}

async function click(window, selector) {
  const el = window.document.querySelector(selector);
  if (!el) throw new Error(`找不到元素 ${selector}`);
  el.click();
}

async function main() {
  ensureFixtures();
  console.log(`jsdom smoke against ${BASE}；夹具目录 ${FIX}`);
  const dom = await JSDOM.fromURL(BASE + '/', {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    beforeParse(window) {
      // 让页面里的 fetch 走 Node 全局 fetch，打到真实 Flask
      window.fetch = (url, opts) => globalThis.fetch(new URL(url, BASE + '/').toString(), opts);
      window.Element.prototype.scrollIntoView = function () {};
      window.HTMLElement.prototype.scrollIntoView = function () {};
    },
  });
  const { window } = dom;
  const doc = window.document;

  // 1) 初始自动载入样例并跑完：2 张 KPI 卡、13 行明细、完整甘特图
  await waitFor(() => doc.querySelectorAll('#kpi-grid .kpi-card').length === 2, 'KPI 卡');
  await waitFor(() => doc.querySelectorAll('#detail-table-slot tbody tr').length === 13, '样例 13 行明细');
  assert(doc.querySelector('svg.gantt:not(.overview)'), '样例小批次渲染逐帧甘特时序图（表单试跑可看时序图）');
  assert(!doc.querySelector('svg.overview'), '13 帧不使用大批次概览图');
  assert(doc.querySelector('#file-card'), '页面含批次文件导入卡片');
  assert(doc.querySelector('#batch-file') && doc.querySelector('#btn-file-run'), '文件选择 input 与运行按钮存在');
  assert(doc.querySelector('#btn-file-clear').hidden === true, '初始未选文件时「移除所选文件」按钮 hidden');
  const pagerInfo0 = doc.querySelector('.pager-info') && doc.querySelector('.pager-info').textContent;
  assert(/共\s*13\s*帧/.test(pagerInfo0 || ''), `样例分页信息显示共 13 帧（${pagerInfo0}）`);

  // 2) 用 sample_data.json 走文件流程
  await selectFileReady(window, 'sample_data.json');
  assert(!doc.querySelector('#btn-file-run').disabled, '选文件后文件运行按钮可用');
  assert(doc.querySelector('#btn-file-clear').hidden === false, '选文件后「移除所选文件」按钮显示');
  await click(window, '#btn-file-run');
  await waitFor(() => /文件批次：sample_data\.json/.test(doc.querySelector('#result-source')?.textContent || ''),
    '文件运行后来源徽章');
  await waitFor(() => doc.querySelectorAll('#detail-table-slot tbody tr').length === 13, '文件样例明细 13 行');
  assert(doc.querySelector('#result-source').classList.contains('source-file'), '来源徽章为文件样式');
  assert(!doc.querySelector('#error-box:not([hidden])'), '文件样例运行无错误框');

  // 3) 300 帧批次：分页 100/页 → 3 页，翻页内容变化
  await selectFileReady(window, 'ok_300.json');
  await click(window, '#btn-file-run');
  await waitFor(() => /第\s*1\s*\/\s*3\s*页/.test(doc.querySelector('.pager-info')?.textContent || ''), '300 帧分 3 页');
  let rows = doc.querySelectorAll('#detail-table-slot tbody tr');
  assert(rows.length === 100, `默认每页 100 行（实际 ${rows.length}）`);
  assert(doc.querySelector('#detail-table-slot tbody tr:first-child .fid')?.textContent === 'A1', '第 1 页首帧 A1');
  await click(window, '[data-page="next"]');
  await sleep(100);
  assert(doc.querySelector('#detail-table-slot tbody tr:first-child .fid')?.textContent === 'A101',
    '下一页首帧为 A101（按入口/行号排序分页）');
  await click(window, '[data-page="last"]');
  await sleep(100);
  assert(/第\s*3\s*\/\s*3\s*页/.test(doc.querySelector('.pager-info').textContent), '末页页码 3/3');
  assert(doc.querySelector('#detail-table-slot tbody tr:first-child .fid')?.textContent === 'B51',
    '末页首帧 B51（A 口 150 帧占前 1.5 页）');
  // 每页 200 行
  const sizeSel = doc.querySelector('#page-size');
  sizeSel.value = '200';
  sizeSel.dispatchEvent(new window.Event('change', { bubbles: true }));
  await sleep(100);
  assert(doc.querySelectorAll('#detail-table-slot tbody tr').length === 200, '切换每页 200 行后渲染 200 行');
  assert(/第\s*1\s*\/\s*2\s*页/.test(doc.querySelector('.pager-info').textContent), '200/页时共 2 页并回到第 1 页');
  // 恢复每页 100 行，再测 600 帧的概览分支
  const sizeSelBack = doc.querySelector('#page-size');
  sizeSelBack.value = '100';
  sizeSelBack.dispatchEvent(new window.Event('change', { bubbles: true }));
  await sleep(100);

  // 4) 600 帧：超过 500 阈值 → 概览图；分页 6 页
  await selectFileReady(window, 'ok_600.json');
  await click(window, '#btn-file-run');
  await waitFor(() => /第\s*1\s*\/\s*6\s*页/.test(doc.querySelector('.pager-info')?.textContent || ''), '600 帧分 6 页');
  assert(doc.querySelector('svg.overview'), 'n>500 渲染合并概览时序图');
  assert(doc.querySelectorAll('#detail-table-slot tbody tr').length === 100, '大批次明细仍按 100 行分页');
  const overviewPaths = doc.querySelectorAll('svg.overview path').length;
  const mergedSubpaths = Array.from(doc.querySelectorAll('svg.overview path'))
    .reduce((acc, p) => acc + ((p.getAttribute('d') || '').match(/M/g) || []).length, 0);
  assert(overviewPaths <= 10 && mergedSubpaths >= 600,
    `概览图用少量合并路径承载全部帧（path 数 ${overviewPaths}，合并矩形子路径 ${mergedSubpaths} ≥ 600）`);

  // 5) 服务端校验失败（同口重叠）：错误框出现，上一批 600 帧结果仍在
  await selectFileReady(window, 'bad_overlap.json');
  await click(window, '#btn-file-run');
  await waitFor(() => !doc.querySelector('#error-box').hidden && /重叠/.test(doc.querySelector('#error-box').textContent),
    '服务端 400 重叠错误显示');
  assert(!doc.querySelector('#results').hidden, '校验失败后结果区仍可见（上一批成功结果保留）');
  assert(/ok_600\.json|600 帧/.test(doc.querySelector('#result-source').textContent),
    `来源徽章仍指向上一批（${doc.querySelector('#result-source').textContent}）`);
  assert(/第\s*1\s*\/\s*6\s*页/.test(doc.querySelector('.pager-info').textContent), '分页仍停留在上一批 600 帧');

  // 6) 客户端 JSON 解析失败：同样保留旧结果
  await selectFileReady(window, 'bad_json.json', 'file-bad');
  assert(!doc.querySelector('#results').hidden && /第\s*1\s*\/\s*6\s*页/.test(doc.querySelector('.pager-info').textContent),
    '非法 JSON 后上一批结果与分页仍可查看');

  // 7) 回到表单试跑：初始样例已在表单中，点运行 → 表单徽章 + 完整甘特图
  await click(window, '#btn-run');
  await waitFor(() => doc.querySelector('#result-source.source-form'), '表单运行后来源徽章为表单');
  await waitFor(() => doc.querySelectorAll('#detail-table-slot tbody tr').length === 13, '表单运行恢复 13 行明细');
  assert(doc.querySelector('svg.gantt:not(.overview)'), '表单试跑可查看逐帧时序图');
  assert(!doc.querySelector('#error-box:not([hidden])'), '表单运行无错误');

  console.log(`\n${'#'.repeat(80)}`);
  if (failures.length) {
    console.log(`JSDOM_SMOKE_FAIL：${failures.length} 项`);
    failures.forEach((m) => console.log('  - ' + m));
    process.exit(1);
  }
  console.log('JSDOM_SMOKE_PASS：页面初始样例、文件流程、分页、概览图、失败保旧、表单时序图全部通过');
  process.exit(0);
}

main().catch((e) => {
  console.error('JSDOM_SMOKE_ERROR', e);
  process.exit(2);
});
