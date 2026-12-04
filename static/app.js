/* 交换机相机帧提前转发演练台 —— 前端逻辑（原生 JS，无外部依赖） */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const PORT_COLORS = { A: '#2563eb', B: '#0d9488' };
const STATUS_META = {
  delivered:              { label: '好帧送达',                bar: '#16a34a', text: '#15803d' },
  bad_receiver_drop:      { label: '坏帧已发完·接收端丢弃',  bar: '#dc2626', text: '#b91c1c' },
  bad_pre_drop:           { label: '坏帧收齐即弃·未开传',   bar: '#f59e0b', text: '#b45309' },
  full_new:               { label: '槽满·丢弃新帧',          bar: '#94a3b8', text: '#475569' },
  evicted:                { label: '槽满·被抢占丢弃',        bar: '#ea580c', text: '#c2410c' },
};

// 超过该帧数时，逐帧甘特改为按状态合并绘制的大批次概览图；明细表始终分页。
const FULL_CHART_MAX = 500;
const MAX_BATCH_FRAMES = 20000;

const state = {
  rates: { a: '100', b: '100', e: '100' },
  slots: '4',
  policy: 'drop_new',
  frames: { A: [], B: [] },
  uid: 1,
};

let lastResult = null;
let activeMode = 'cut';
let initialRunDone = false;
let runSeq = 0;

// 文件批次与分页状态（分页页码按模式分别记忆）
let filePayload = null;
let fileMeta = null;
let detailPage = { cut: 1, saf: 1 };
let pageSize = 100;
let resultSource = null;

/* ---------------- 工具 ---------------- */

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtMs(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  const d = Math.abs(n) >= 1 ? 3 : Math.abs(n) >= 0.01 ? 4 : 6;
  return String(parseFloat(n.toFixed(d)));
}

function niceTicks(max, count = 8) {
  if (!(max > 0)) return { ticks: [0], step: 1 };
  const raw = max / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  let step;
  if (norm < 1.5) step = 1 * mag;
  else if (norm < 3) step = 2 * mag;
  else if (norm < 7) step = 5 * mag;
  else step = 10 * mag;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.25; v += step) {
    ticks.push(Math.round(v * 1e9) / 1e9);
  }
  return { ticks, step };
}

function orderedFrames(res) {
  return [...res.frames].sort((a, b) => a.port_index - b.port_index || a.row - b.row);
}

function sharedTimeMax(data) {
  const vals = [0];
  for (const mode of ['saf', 'cut']) {
    for (const f of data.results[mode].frames) {
      for (const k of ['t0_ms', 'hdr_end_ms', 'rx_end_ms', 'tx_start_ms', 'tx_end_ms', 'drop_time_ms']) {
        if (f[k] !== null && f[k] !== undefined) vals.push(Number(f[k]));
      }
    }
  }
  return Math.max(...vals) * 1.06 || 1;
}

/* ---------------- 帧表 ---------------- */

function rowHTML(port, row, idx) {
  const crcCls = row.crc ? 'ok' : 'bad';
  return `
    <tr data-idx="${idx}">
      <td class="col-idx">${idx + 1}</td>
      <td><input type="text" inputmode="decimal" data-field="t" value="${escapeHtml(row.t)}" placeholder="0.000" aria-label="${port} 口第 ${idx + 1} 帧到达时刻 ms"></td>
      <td><input type="number" min="14" step="1" data-field="len" value="${escapeHtml(row.len)}" aria-label="${port} 口第 ${idx + 1} 帧长度字节"></td>
      <td>
        <select class="crc-select ${crcCls}" data-field="crc" aria-label="${port} 口第 ${idx + 1} 帧 CRC">
          <option value="true"${row.crc ? ' selected' : ''}>✓ 正确</option>
          <option value="false"${!row.crc ? ' selected' : ''}>✗ 错误</option>
        </select>
      </td>
      <td class="col-op"><button class="del-btn" data-del="${port}" data-idx="${idx}" title="删除该帧" aria-label="删除 ${port} 口第 ${idx + 1} 帧">✕</button></td>
    </tr>`;
}

function renderTables(onlyPort) {
  for (const p of ['A', 'B']) {
    if (onlyPort && onlyPort !== p) continue;
    const tbody = $(`#tbody-${p}`);
    const rows = state.frames[p];
    if (!rows.length) {
      tbody.innerHTML = `<tr class="empty-row"><td colspan="5">暂无帧，点击下方「＋ 添加 ${p} 帧」</td></tr>`;
    } else {
      tbody.innerHTML = rows.map((r, i) => rowHTML(p, r, i)).join('');
    }
    $(`#count-${p}`).textContent = `${rows.length} 帧`;
  }
}

function syncParamInputs() {
  $('#rate-a').value = state.rates.a;
  $('#rate-b').value = state.rates.b;
  $('#rate-e').value = state.rates.e;
  $('#slots').value = state.slots;
  const radio = document.querySelector(`input[name="policy"][value="${state.policy}"]`);
  if (radio) radio.checked = true;
}

function loadSample(sample) {
  state.rates = {
    a: String(sample.rates.a ?? '100'),
    b: String(sample.rates.b ?? '100'),
    e: String(sample.rates.e ?? '100'),
  };
  state.slots = String(sample.slots ?? 4);
  state.policy = sample.policy || 'drop_new';
  state.frames = { A: [], B: [] };
  for (const f of sample.frames || []) {
    const p = f.port === 'B' || f.port === 1 ? 'B' : 'A';
    state.frames[p].push({
      id: ++state.uid,
      t: String(f.t_ms ?? f.t ?? ''),
      len: String(f.length ?? 1500),
      crc: f.crc ?? f.crc_ok ?? true,
    });
  }
  syncParamInputs();
  renderTables();
}

function collectPayload() {
  state.rates.a = $('#rate-a').value.trim();
  state.rates.b = $('#rate-b').value.trim();
  state.rates.e = $('#rate-e').value.trim();
  state.slots = $('#slots').value.trim();
  const policyRadio = document.querySelector('input[name="policy"]:checked');
  state.policy = policyRadio ? policyRadio.value : 'drop_new';

  const frames = [];
  for (const p of ['A', 'B']) {
    state.frames[p].forEach((r) => {
      frames.push({
        port: p,
        t_ms: r.t,
        length: r.len === '' ? null : Number(r.len),
        crc: r.crc,
      });
    });
  }
  return {
    rates: { a: state.rates.a, b: state.rates.b, e: state.rates.e },
    slots: state.slots === '' ? null : Number(state.slots),
    policy: state.policy,
    frames,
  };
}

/* ---------------- 结果渲染 ---------------- */

function showError(msg) {
  const box = $('#error-box');
  box.hidden = false;
  box.textContent = msg;
  // 校验失败时不清理 lastResult：上一批成功结果仍留在页面上可查看。
  if (box && typeof box.scrollIntoView === 'function') {
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}
function hideError() {
  const box = $('#error-box');
  box.hidden = true;
  box.textContent = '';
}

function buildCallout(data) {
  const cut = data.results.cut.summary;
  const saf = data.results.saf.summary;
  const lines = [];

  if (cut.bad_after_tx_receiver_drop > 0) {
    lines.push(
      `直通（边收边发）有 <b class="text-bad">${cut.bad_after_tx_receiver_drop}</b> 个 CRC 坏帧在整帧收齐前就已开传` +
      `（${cut.bad_after_tx_ids.map(escapeHtml).join('、')}），只能按出口线速把整帧连续发完，累计占线 ` +
      `<b class="text-bad">${fmtMs(cut.bad_egress_occupy_ms)} ms</b>，单帧最长 ` +
      `<b class="text-bad">${fmtMs(cut.bad_egress_max_ms)} ms</b>，发完后由接收端丢弃。`
    );
  } else {
    lines.push('直通模式下本批坏帧均未获得开传（多在出口排队期间 CRC 已确认），坏帧出口占线为 0 ms。');
  }

  lines.push(
    `存储转发（收齐再发）以整帧收齐为可发时刻，而 CRC 恰在收齐时才知道，因此 ` +
    `<b class="text-good">${saf.bad_pre_tx_dropped}</b> 个坏帧全部「未开传即丢」，坏帧出口占线 ` +
    `<b class="text-good">0 ms</b>；代价是好帧开传更晚——好帧首字节到开传的平均延迟：存储转发 ` +
    `<b>${fmtMs(saf.avg_start_delay_ms)} ms</b>，直通 <b>${fmtMs(cut.avg_start_delay_ms)} ms</b>。`
  );

  const cg = cut.good_squeezed_ids;
  const sg = saf.good_squeezed_ids;
  lines.push(
    `缓冲满导致的好帧损失：直通被挤掉 <b class="${cg.length ? 'text-bad' : 'text-good'}">${cg.length}</b> 帧` +
    `（${cg.length ? cg.map(escapeHtml).join('、') : '无'}）；存储转发被挤掉 ` +
    `<b class="${sg.length ? 'text-bad' : 'text-good'}">${sg.length}</b> 帧` +
    `（${sg.length ? sg.map(escapeHtml).join('、') : '无'}）。`
  );

  lines.push(
    `当前满槽策略：<b>${escapeHtml(data.input.policy_label)}</b>；峰值占用槽位：直通 ${cut.peak_slots}/${cut.slots}，` +
    `存储转发 ${saf.peak_slots}/${saf.slots}。可切换上方策略后重新运行，对比抢占行为。`
  );

  return `<div class="callout-title">本批对比要点</div><ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>`;
}

function kpiCard(modeKey, s) {
  const meta = modeKey === 'cut'
    ? { cls: 'cut', badge: '边收边发', sub: '直通：14 字节帧头收齐即可排队开传' }
    : { cls: 'saf', badge: '收齐再发', sub: '存储转发：整帧收齐、CRC 可知后才开传' };
  const squeezed = s.good_squeezed_ids;
  return `
  <div class="kpi-card mode-${meta.cls}">
    <div class="kpi-card-head">
      <span class="mode-badge ${meta.cls}">${meta.badge}</span>
      <span class="sub">${meta.sub}</span>
    </div>
    <div class="kpi-main">
      <div class="kpi good"><b>${s.delivered_good}</b><span>好帧送达</span></div>
      <div class="kpi bad"><b>${s.bad_after_tx_receiver_drop}</b><span>坏帧上线·接收端丢</span></div>
      <div class="kpi warn"><b>${s.bad_pre_tx_dropped}</b><span>坏帧未发即弃</span></div>
      <div class="kpi muted"><b>${s.dropped_full_new + s.evicted_old}</b><span>缓冲压力丢帧</span></div>
    </div>
    <ul class="kpi-meta">
      <li>坏帧出口累计占线：<span class="${s.bad_egress_occupy_ms > 0 ? 'hl-bad' : 'hl-good'}">${fmtMs(s.bad_egress_occupy_ms)} ms</span>（最长 ${fmtMs(s.bad_egress_max_ms)} ms）</li>
      <li>好帧被挤掉：<b class="${squeezed.length ? 'hl-bad' : 'hl-good'}">${s.good_squeezed}</b> 帧${squeezed.length ? `（${squeezed.map(escapeHtml).join('、')}）` : '（无）'}</li>
      <li>槽满丢新 ${s.dropped_full_new} 帧${s.full_new_ids.length ? `（${s.full_new_ids.map(escapeHtml).join('、')}）` : ''}；抢占旧帧 ${s.evicted_old} 帧${s.evicted_ids.length ? `（被抢：${s.evicted_ids.map(escapeHtml).join('、')}）` : ''}</li>
      <li>峰值槽位 ${s.peak_slots}/${s.slots}；出口累计忙时 ${fmtMs(s.egress_busy_ms)} ms；末帧发完 ${fmtMs(s.last_tx_end_ms)} ms</li>
    </ul>
  </div>`;
}

function renderResults(data) {
  lastResult = data;
  detailPage = { cut: 1, saf: 1 };
  const badge = $('#result-source');
  if (resultSource) {
    badge.hidden = false;
    if (resultSource.type === 'file') {
      badge.className = 'source-badge source-file';
      badge.textContent = `📄 文件批次：${resultSource.name} · ${data.results.cut.summary.total} 帧 × 2 模式`;
    } else {
      badge.className = 'source-badge source-form';
      badge.textContent = `📝 表单批次：${data.results.cut.summary.total} 帧 × 2 模式`;
    }
  } else {
    badge.hidden = true;
  }
  $('#compare-callout').innerHTML = buildCallout(data);
  $('#kpi-grid').innerHTML = ['cut', 'saf'].map((m) => kpiCard(m, data.results[m].summary)).join('');
  $('#results').hidden = false;
  renderDetail(activeMode);
}

function renderDetail(mode) {
  activeMode = mode;
  $$('#mode-tabs .tab').forEach((t) => {
    const on = t.dataset.mode === mode;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const res = lastResult.results[mode];
  const tMax = sharedTimeMax(lastResult);
  const n = res.frames.length;
  const large = n > FULL_CHART_MAX;
  const chartHTML = large
    ? overviewGanttSVG(res, tMax)
    : ganttSVG(res, tMax);
  const chartTitle = large
    ? '大批次概览时序（按结局/入口合并绘制，单位 ms，两模式共用时间轴）'
    : '逐帧收发时序（单位 ms，两种模式共用时间轴）';
  const chartSub = large
    ? `本批 ${n.toLocaleString()} 帧，逐帧甘特图节点过多，此处把出口发送区间按结局合并为色带、入线接收按入口合并、丢弃点按结局合并为刻度；单帧精确时刻请看下方分页明细表（可翻页/调每页行数）。`
    : '每帧上行细条为入线接收区间（左端竖线为 14 字节帧头收齐时刻）；下行粗条为出口连续发送区间；✕ 为丢弃点。悬停色块可见精确时刻与原因。';
  const panel = $('#tab-panel');
  panel.innerHTML = `
    <div class="chart-block">
      <p class="chart-title">${chartTitle}</p>
      <p class="chart-sub">${chartSub}</p>
      <div class="legend">
        <span class="legend-item"><span class="legend-swatch" style="background:${PORT_COLORS.A};opacity:.45"></span>入口 A 接收</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${PORT_COLORS.B};opacity:.45"></span>入口 B 接收</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${STATUS_META.delivered.bar}"></span>好帧出口发送</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${STATUS_META.bad_receiver_drop.bar}"></span>坏帧出口发送（接收端丢弃）</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${STATUS_META.bad_pre_drop.bar}"></span>坏帧未开传丢弃</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${STATUS_META.evicted.bar}"></span>抢占丢弃</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${STATUS_META.full_new.bar}"></span>槽满丢新</span>
      </div>
      <div class="svg-scroll">${chartHTML}</div>
    </div>
    <div class="chart-block">
      <p class="chart-title">共享缓冲槽占用曲线</p>
      <p class="chart-sub">每个被接收帧自首字节到达起占 1 槽，丢弃或出口发完释放；红色虚线为槽数上限。</p>
      <div class="svg-scroll">${occupancySVG(res, tMax)}</div>
    </div>
    <div class="chart-block">
      <p class="chart-title">逐帧明细 <span class="chart-count">（共 ${n.toLocaleString()} 帧，分页显示）</span></p>
      <div class="table-wrap" id="detail-table-wrap"><div id="detail-table-slot"></div></div>
      <div id="detail-pager-slot"></div>
    </div>`;
  renderDetailTable();
}

/* ---------------- SVG 甘特图 ---------------- */

function ganttSVG(res, tMax) {
  const frames = orderedFrames(res);
  const W = 1080;
  const LW = 60;
  const R = 18;
  const plotW = W - LW - R;
  const rowH = 38;
  const topY = 16;
  const axisGap = 34;
  const H = topY + frames.length * rowH + axisGap;
  const X = (t) => LW + (Number(t) / tMax) * plotW;
  const { ticks } = niceTicks(tMax, 10);

  let svg = `<svg class="gantt" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(res.mode_label)}逐帧时序图" xmlns="http://www.w3.org/2000/svg">`;
  // 网格 + 时间轴
  for (const tk of ticks) {
    const x = X(tk);
    svg += `<line class="grid-line" x1="${x.toFixed(1)}" y1="${topY - 6}" x2="${x.toFixed(1)}" y2="${H - axisGap + 6}"/>`;
    svg += `<text class="axis-label" x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle">${escapeHtml(fmtMs(tk))}</text>`;
  }
  svg += `<line x1="${LW}" y1="${H - axisGap + 6}" x2="${W - R}" y2="${H - axisGap + 6}" stroke="#94a3b8" stroke-width="1"/>`;
  svg += `<text class="axis-label" x="${W - R}" y="${H - 26}" text-anchor="end" style="font-size:11px;font-weight:700;fill:#334155">时间 (ms)</text>`;

  frames.forEach((f, i) => {
    const rowTop = topY + i * rowH;
    const cy = rowTop + rowH / 2;
    const pColor = PORT_COLORS[f.port] || '#64748b';
    const st = STATUS_META[f.status] || STATUS_META.full_new;

    if (i % 2 === 1) {
      svg += `<rect x="${LW}" y="${rowTop + 2}" width="${plotW}" height="${rowH - 4}" rx="6" fill="#f8fafc"/>`;
    }
    // 行标签
    svg += `<circle cx="16" cy="${cy.toFixed(1)}" r="4.5" fill="${pColor}"/>`;
    svg += `<text class="gantt-label" x="26" y="${(cy + 4).toFixed(1)}">${escapeHtml(f.fid)}</text>`;
    if (!f.crc_ok) {
      svg += `<text x="${52}" y="${(cy + 4).toFixed(1)}" font-size="11" fill="#dc2626" font-weight="800">✗</text>`;
    }

    // 入线接收细条（全程按入口线速）
    const rxX = X(f.t0_ms);
    const rxW = Math.max(1.2, X(f.rx_end_ms) - rxX);
    svg += `<rect x="${rxX.toFixed(2)}" y="${(cy - 12).toFixed(1)}" width="${rxW.toFixed(2)}" height="7" rx="2.5" fill="${pColor}" opacity="0.30" stroke="${pColor}" stroke-width="0.8">
      <title>${escapeHtml(`${f.fid}（入口 ${f.port}${f.crc_ok ? '，CRC 正确' : '，CRC 错误'}）入线接收：${fmtMs(f.t0_ms)} → ${fmtMs(f.rx_end_ms)} ms，${f.length} 字节 @ ${f.rate_in_mbps} Mbps`)}</title></rect>`;
    // 帧头收齐刻度
    const hx = X(f.hdr_end_ms);
    svg += `<line x1="${hx.toFixed(2)}" y1="${(cy - 14).toFixed(1)}" x2="${hx.toFixed(2)}" y2="${(cy - 3).toFixed(1)}" stroke="${pColor}" stroke-width="1.6"/>`;

    if (f.tx_start_ms !== null && f.tx_end_ms !== null) {
      const txX = X(f.tx_start_ms);
      const txW = Math.max(2, X(f.tx_end_ms) - txX);
      const tip = `${f.fid} 出口发送：${fmtMs(f.tx_start_ms)} → ${fmtMs(f.tx_end_ms)} ms，连续占线 ${fmtMs(f.tx_duration_ms)} ms（${f.length} 字节）；结果：${f.status_label}${f.drop_reason ? '；' + f.drop_reason : ''}`;
      svg += `<rect x="${txX.toFixed(2)}" y="${(cy + 2).toFixed(1)}" width="${txW.toFixed(2)}" height="14" rx="3.5" fill="${st.bar}">
        <title>${escapeHtml(tip)}</title></rect>`;
      // 时长标签
      const durText = `${fmtMs(f.tx_duration_ms)}`;
      if (txW >= 52) {
        svg += `<text x="${(txX + 6).toFixed(1)}" y="${(cy + 12).toFixed(1)}" font-size="10" font-weight="700" fill="#fff">${durText}</text>`;
      } else if (f.status === 'bad_receiver_drop') {
        svg += `<text class="gantt-dur" x="${(txX + txW + 5).toFixed(1)}" y="${(cy + 12).toFixed(1)}" fill="${st.text}">${durText}ms</text>`;
      }
    } else {
      // 丢弃点 ✕
      const dt = f.drop_time_ms !== null ? f.drop_time_ms : f.t0_ms;
      const dx = X(dt);
      const my = cy + 9;
      const reason = f.drop_reason || f.status_label;
      svg += `<g><title>${escapeHtml(`${f.fid}：${f.status_label}；${reason}`)}</title>
        <circle cx="${dx.toFixed(1)}" cy="${my.toFixed(1)}" r="8" fill="#fff" stroke="${st.bar}" stroke-width="1.6"/>
        <path d="M ${(dx - 3.6).toFixed(1)} ${(my - 3.6).toFixed(1)} L ${(dx + 3.6).toFixed(1)} ${(my + 3.6).toFixed(1)} M ${(dx + 3.6).toFixed(1)} ${(my - 3.6).toFixed(1)} L ${(dx - 3.6).toFixed(1)} ${(my + 3.6).toFixed(1)}"
          stroke="${st.bar}" stroke-width="2" stroke-linecap="round"/></g>`;
    }
  });

  svg += `</svg>`;
  return svg;
}

/* ---------------- 大批次概览时序（按状态/入口合并路径，O(n) 节点） ---------------- */

function overviewGanttSVG(res, tMax) {
  const frames = orderedFrames(res);
  const W = 1080;
  const LW = 70;
  const R = 18;
  const plotW = W - LW - R;
  const H = 168;
  const top = 14;
  const axisGap = 30;
  const X = (t) => LW + (Number(t) / tMax) * plotW;
  const { ticks } = niceTicks(tMax, 10);

  // 四条泳道的纵向中心
  const laneA = 26;   // 入口 A 接收
  const laneB = 44;   // 入口 B 接收
  const laneTx = 72;  // 出口发送（按结局着色）
  const laneDrop = 104; // 丢弃点刻度
  const rxH = 7;
  const txH = 16;

  let svg = `<svg class="gantt overview" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(res.mode_label)}大批次概览时序图" xmlns="http://www.w3.org/2000/svg">`;
  for (const tk of ticks) {
    const x = X(tk);
    svg += `<line class="grid-line" x1="${x.toFixed(1)}" y1="${top - 4}" x2="${x.toFixed(1)}" y2="${H - axisGap + 6}"/>`;
    svg += `<text class="axis-label" x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle">${escapeHtml(fmtMs(tk))}</text>`;
  }
  svg += `<line x1="${LW}" y1="${H - axisGap + 6}" x2="${W - R}" y2="${H - axisGap + 6}" stroke="#94a3b8" stroke-width="1"/>`;

  // 泳道底色与标签
  const lanes = [
    [laneA - rxH / 2 - 3, rxH + 6, '#f1f5f9', '入口 A 接收'],
    [laneB - rxH / 2 - 3, rxH + 6, '#f1f5f9', '入口 B 接收'],
    [laneTx - txH / 2 - 3, txH + 6, '#f8fafc', '出口发送'],
    [laneDrop - 8, 16, '#f8fafc', '丢弃点'],
  ];
  for (const [y, h, fill, label] of lanes) {
    svg += `<rect x="${LW}" y="${y}" width="${plotW}" height="${h}" rx="6" fill="${fill}"/>`;
    svg += `<text class="gantt-label" x="10" y="${y + h / 2 + 4}" style="font-size:11px">${label}</text>`;
  }

  // 入线接收：按入口合并为单条 path（每帧一个矩形子路径）
  for (const p of [0, 1]) {
    const cy = p === 0 ? laneA : laneB;
    const color = PORT_COLORS[p === 0 ? 'A' : 'B'];
    let d = '';
    let count = 0;
    for (const f of frames) {
      if (f.port_index !== p) continue;
      const x = X(f.t0_ms);
      const w = Math.max(0.6, X(f.rx_end_ms) - x);
      const y = cy - rxH / 2;
      d += `M${x.toFixed(2)} ${y.toFixed(1)}h${w.toFixed(2)}v${rxH}h${(-w).toFixed(2)}Z`;
      count += 1;
    }
    svg += `<path d="${d}" fill="${color}" opacity="0.32" stroke="${color}" stroke-width="0.4"><title>入口 ${p === 0 ? 'A' : 'B'} 入线接收区间共 ${count} 帧（详见分页明细）</title></path>`;
  }

  // 出口发送：按结局状态各合并为一条 path
  const txByStatus = new Map();
  const dropByStatus = new Map();
  for (const f of frames) {
    if (f.tx_start_ms !== null && f.tx_end_ms !== null) {
      let d = txByStatus.get(f.status) || '';
      const x = X(f.tx_start_ms);
      const w = Math.max(1.2, X(f.tx_end_ms) - x);
      const y = laneTx - txH / 2;
      d += `M${x.toFixed(2)} ${y.toFixed(1)}h${w.toFixed(2)}v${txH}h${(-w).toFixed(2)}Z`;
      txByStatus.set(f.status, d);
    } else {
      const dt = f.drop_time_ms !== null ? f.drop_time_ms : f.t0_ms;
      const x = X(dt);
      let d = dropByStatus.get(f.status) || '';
      // 小菱形/竖刻度：用 3px 竖线合并
      d += `M${x.toFixed(2)} ${laneDrop - 5}v10`;
      dropByStatus.set(f.status, d);
    }
  }
  for (const [status, d] of txByStatus) {
    const meta = STATUS_META[status] || STATUS_META.full_new;
    svg += `<path d="${d}" fill="${meta.bar}" opacity="0.9"><title>${escapeHtml(meta.label)}：出口发送区间（同色合并，单帧时刻见明细）</title></path>`;
  }
  for (const [status, d] of dropByStatus) {
    const meta = STATUS_META[status] || STATUS_META.full_new;
    svg += `<path d="${d}" fill="none" stroke="${meta.bar}" stroke-width="1.4" stroke-linecap="round"><title>${escapeHtml(meta.label)}：丢弃时刻刻度（同色合并）</title></path>`;
  }

  svg += `<text class="axis-label" x="${W - R}" y="${H - 26}" text-anchor="end" style="font-size:11px;font-weight:700;fill:#334155">时间 (ms)</text>`;
  svg += `</svg>`;
  return svg;
}

/* ---------------- 槽位占用曲线 ---------------- */

function occupancySVG(res, tMax) {
  const pts = res.occupancy || [];
  const slots = res.summary.slots;
  const peak = res.summary.peak_slots;
  const W = 1080;
  const LW = 60;
  const R = 18;
  const plotW = W - LW - R;
  const H = 172;
  const top = 18;
  const bottom = 32;
  const plotH = H - top - bottom;
  const yMax = Math.max(slots, peak, 1) + 1;
  const X = (t) => LW + (Number(t) / tMax) * plotW;
  const Y = (c) => top + (1 - c / yMax) * plotH;
  const { ticks } = niceTicks(tMax, 10);
  const yTicks = niceTicks(yMax, 5);

  let svg = `<svg class="occ" viewBox="0 0 ${W} ${H}" role="img" aria-label="共享缓冲槽占用曲线" xmlns="http://www.w3.org/2000/svg">`;
  // 横向网格 + Y 刻度
  for (const yt of yTicks.ticks) {
    const y = Y(yt);
    svg += `<line class="grid-line" x1="${LW}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}"/>`;
    svg += `<text class="axis-label" x="${LW - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${yt}</text>`;
  }
  // X 轴刻度
  for (const tk of ticks) {
    const x = X(tk);
    svg += `<line class="grid-line" x1="${x.toFixed(1)}" y1="${top}" x2="${x.toFixed(1)}" y2="${top + plotH}"/>`;
    svg += `<text class="axis-label" x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle">${escapeHtml(fmtMs(tk))}</text>`;
  }
  // 槽数上限线
  const ly = Y(slots);
  svg += `<line class="limit-line" x1="${LW}" y1="${ly.toFixed(1)}" x2="${W - R}" y2="${ly.toFixed(1)}"/>`;
  svg += `<text class="limit-text" x="${W - R}" y="${(ly - 5).toFixed(1)}" text-anchor="end">槽数上限 ${slots}</text>`;

  // 阶梯面积 + 线（post-step：到新时刻先水平再垂直）
  if (pts.length) {
    let line = `M ${X(pts[0][0]).toFixed(2)} ${Y(pts[0][1]).toFixed(2)}`;
    for (let i = 1; i < pts.length; i++) {
      line += ` H ${X(pts[i][0]).toFixed(2)} V ${Y(pts[i][1]).toFixed(2)}`;
    }
    const lastX = X(pts[pts.length - 1][0]);
    const area = `${line} L ${lastX.toFixed(2)} ${Y(0).toFixed(2)} L ${X(pts[0][0]).toFixed(2)} ${Y(0).toFixed(2)} Z`;
    svg += `<path class="occ-area" d="${area}"/>`;
    svg += `<path class="occ-line" d="${line}"/>`;
  }
  svg += `<text class="axis-label" x="${LW}" y="${H - 24}" style="font-size:11px;font-weight:700;fill:#334155">槽数</text>`;
  svg += `</svg>`;
  return svg;
}

/* ---------------- 明细表（分页） ---------------- */

function detailTableHTML(rows) {
  const body = rows.map((f) => {
    const st = STATUS_META[f.status] || { label: f.status_label };
    const reason = f.drop_reason
      ? escapeHtml(f.drop_reason)
      : (f.status === 'delivered'
        ? `按出口线速连续发完 ${f.length} 字节（占线 ${fmtMs(f.tx_duration_ms)} ms），接收端 CRC 正确，帧完整送达。`
        : '—');
    return `
    <tr class="row-${f.status}">
      <td class="fid">${escapeHtml(f.fid)}</td>
      <td><span class="port-tag p${f.port_index}">${f.port}</span></td>
      <td>${f.crc_ok ? '<span class="crc ok">✓ 正确</span>' : '<span class="crc bad">✗ 错误</span>'}</td>
      <td class="num">${fmtMs(f.t0_ms)}</td>
      <td class="num">${fmtMs(f.hdr_end_ms)}</td>
      <td class="num">${fmtMs(f.rx_end_ms)}</td>
      <td class="num">${fmtMs(f.tx_start_ms)}</td>
      <td class="num">${fmtMs(f.tx_end_ms)}</td>
      <td class="num">${f.tx_duration_ms === null ? '—' : fmtMs(f.tx_duration_ms)}</td>
      <td class="num">${f.start_delay_ms === null ? '—' : fmtMs(f.start_delay_ms)}</td>
      <td><span class="badge st-${f.status}">${escapeHtml(f.status_label || st.label)}</span></td>
      <td class="reason">${reason}</td>
    </tr>`;
  }).join('');
  return `
  <table class="detail-table frame-table">
    <thead><tr>
      <th>帧号</th><th>入口</th><th>CRC</th>
      <th style="text-align:right">首字节到达<br>(ms)</th>
      <th style="text-align:right">帧头收齐<br>(ms)</th>
      <th style="text-align:right">整帧收齐<br>(ms)</th>
      <th style="text-align:right">发送开始<br>(ms)</th>
      <th style="text-align:right">发送结束<br>(ms)</th>
      <th style="text-align:right">出口占线<br>(ms)</th>
      <th style="text-align:right">开传延迟*<br>(ms)</th>
      <th>送达结果</th><th>丢弃原因 / 说明</th>
    </tr></thead>
    <tbody>${body}</tbody>
  </table>
  <p class="hint" style="margin:8px 2px 0">* 开传延迟 = 发送开始时刻 − 首字节到达时刻（含帧头接收与出口排队等待）。</p>`;
}

function pagerHTML(total, page, pages, size) {
  const btn = (act, label, opts = {}) =>
    `<button type="button" class="pager-btn" data-page="${act}" ${opts.disabled ? 'disabled' : ''} aria-label="${opts.aria || label}">${label}</button>`;
  return `
  <div class="pager">
    <div class="pager-info">
      共 <b>${total.toLocaleString()}</b> 帧 · 第 <b>${page}</b> / ${pages} 页 · 本页 ${(page - 1) * size + 1}–${Math.min(page * size, total)} 行
    </div>
    <div class="pager-controls">
      <label class="pager-size">每页
        <select id="page-size" aria-label="每页显示行数">
          ${[50, 100, 200, 500].map((n) => `<option value="${n}"${n === size ? ' selected' : ''}>${n}</option>`).join('')}
        </select> 行
      </label>
      ${btn('first', '« 首页', { disabled: page <= 1, aria: '第一页' })}
      ${btn('prev', '‹ 上一页', { disabled: page <= 1, aria: '上一页' })}
      <label class="pager-jump">跳至
        <input id="page-jump" type="number" min="1" max="${pages}" value="${page}" inputmode="numeric" aria-label="跳转页码">
        页
      </label>
      ${btn('next', '下一页 ›', { disabled: page >= pages, aria: '下一页' })}
      ${btn('last', '末页 »', { disabled: page >= pages, aria: '最后一页' })}
    </div>
  </div>`;
}

function renderDetailTable() {
  if (!lastResult) return;
  const res = lastResult.results[activeMode];
  const all = orderedFrames(res);
  const total = all.length;
  const size = pageSize;
  const pages = Math.max(1, Math.ceil(total / size));
  let page = Number(detailPage[activeMode]) || 1;
  page = Math.min(Math.max(1, page), pages);
  detailPage[activeMode] = page;
  const slice = all.slice((page - 1) * size, page * size);
  const slot = $('#detail-table-slot');
  const pagerSlot = $('#detail-pager-slot');
  if (slot) slot.innerHTML = detailTableHTML(slice);
  if (pagerSlot) pagerSlot.innerHTML = pagerHTML(total, page, pages, size);
  const jump = $('#page-jump');
  if (jump) jump.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const v = parseInt(jump.value, 10);
      if (Number.isFinite(v)) {
        detailPage[activeMode] = Math.min(Math.max(1, v), pages);
        renderDetailTable();
      }
    }
  });
}

/* ---------------- 运行与事件绑定 ---------------- */

async function runSimulation({ payload = null, source = 'form', scroll = true } = {}) {
  const seq = ++runSeq;
  const isFile = source === 'file';
  const btn = isFile ? $('#btn-file-run') : $('#btn-run');
  const statusEl = isFile ? $('#file-status') : $('#run-status');
  const bodyPayload = payload || collectPayload();
  btn.disabled = true;
  statusEl.textContent = isFile
    ? '正在按离散事件推演文件批次的两种模式（大批次请稍候）…'
    : '正在按离散事件推演两种模式…';
  hideError();
  try {
    const resp = await fetch('/api/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    });
    const data = await resp.json().catch(() => null);
    if (seq !== runSeq) return; // 已有更新的一次运行，本次结果作废
    if (!resp.ok || !data) {
      // 校验/服务失败：不改动 lastResult 与 #results，上一批成功结果仍可查看
      showError((data && data.error) || `服务返回异常（HTTP ${resp.status}）`);
      statusEl.textContent = '本次运行失败，仍显示上一批成功结果';
      return;
    }
    resultSource = isFile
      ? { type: 'file', name: (fileMeta && fileMeta.name) || '所选文件' }
      : { type: 'form', name: null };
    renderResults(data);
    const n = data.results.cut.summary.total;
    statusEl.textContent = `完成：${n.toLocaleString()} 帧 × 2 模式${isFile ? `（文件 ${resultSource.name}）` : ''}`;
    if (scroll) {
      $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } catch (err) {
    if (seq !== runSeq) return;
    showError(`无法连接仿真服务（${err.message}）。请确认 Flask 已启动（docker compose up 或 python app.py）。`);
    statusEl.textContent = '连接失败，仍显示上一批成功结果';
  } finally {
    if (seq === runSeq) {
      btn.disabled = false;
      const fileBtn = $('#btn-file-run');
      if (fileBtn) fileBtn.disabled = !filePayload;
      setTimeout(() => {
        if (seq === runSeq) statusEl.textContent = '';
      }, 5000);
    }
  }
}

/* ---------------- 批次文件选择 / 校验 ---------------- */

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function renderFileInfo() {
  const info = $('#file-info');
  if (!filePayload || !fileMeta) {
    info.hidden = true;
    info.textContent = '';
    info.className = 'file-info';
    return;
  }
  const frames = Array.isArray(filePayload.frames) ? filePayload.frames.length : 0;
  const r = filePayload.rates || {};
  info.hidden = false;
  info.className = 'file-info file-ok';
  info.innerHTML =
    `已选择 <b>${escapeHtml(fileMeta.name)}</b>（${formatBytes(fileMeta.size)}）：` +
    `<b>${frames.toLocaleString()}</b> 帧 · 速率 A/B/E = ` +
    `${escapeHtml(String(r.a ?? '?'))}/${escapeHtml(String(r.b ?? '?'))}/${escapeHtml(String(r.e ?? '?'))} Mbps · ` +
    `${escapeHtml(String(filePayload.slots ?? 4))} 槽 · 策略 ${escapeHtml(String(filePayload.policy || 'drop_new'))}` +
    `<br><span class="hint">客户端预检通过；权威校验在服务端进行。运行后两模式汇总在上方 KPI 卡，逐帧明细在第 5 步分页查看。</span>`;
}

async function handleFileSelected(file) {
  if (!file) return;
  const info = $('#file-info');
  const fail = (msg) => {
    filePayload = null;
    fileMeta = null;
    $('#btn-file-run').disabled = true;
    $('#btn-file-clear').hidden = true;
    info.hidden = false;
    info.className = 'file-info file-bad';
    info.textContent = `文件「${file.name}」校验未通过：${msg}`;
    // 关键：不清空 lastResult / 不隐藏 #results —— 上一批成功结果继续可看
    showError(`文件校验失败：${msg}（文件：${file.name}）。页面仍保留上一批成功结果，可修改文件后重试。`);
  };
  try {
    const text = await file.text();
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      fail(`不是合法 JSON（${e.message}）`);
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      fail('请求体必须是 JSON 对象（与 /api/simulate 请求同格式）');
      return;
    }
    if (!obj.rates || typeof obj.rates !== 'object') {
      fail('缺少 rates（需包含 a、b、e 三个速率）');
      return;
    }
    if (!Array.isArray(obj.frames) || obj.frames.length === 0) {
      fail('缺少非空 frames 数组');
      return;
    }
    if (obj.frames.length > MAX_BATCH_FRAMES) {
      fail(`单批最多 ${MAX_BATCH_FRAMES.toLocaleString()} 帧，该文件含 ${obj.frames.length.toLocaleString()} 帧，请拆分`);
      return;
    }
    filePayload = obj;
    fileMeta = { name: file.name, size: file.size };
    renderFileInfo();
    $('#btn-file-run').disabled = false;
    $('#btn-file-clear').hidden = false;
    hideError();
  } catch (err) {
    fail(err.message || String(err));
  }
}

function clearSelectedFile() {
  filePayload = null;
  fileMeta = null;
  const input = $('#batch-file');
  if (input) input.value = '';
  renderFileInfo();
  $('#btn-file-run').disabled = true;
  $('#btn-file-clear').hidden = true;
  $('#file-status').textContent = '';
}

async function runFileSimulation() {
  if (!filePayload) {
    showError('请先选择一个现有请求格式的批次 JSON 文件。');
    return;
  }
  await runSimulation({ payload: filePayload, source: 'file' });
}

async function loadSampleAndRun() {
  try {
    const resp = await fetch('/api/sample');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const sample = await resp.json();
    loadSample(sample);
    hideError();
    await runSimulation();
  } catch (err) {
    showError(`载入样例失败：${err.message}`);
  }
}

function wireEvents() {
  $('#btn-run').addEventListener('click', () => runSimulation());
  $('#btn-sample').addEventListener('click', loadSampleAndRun);
  $('#btn-clear').addEventListener('click', () => {
    state.frames = { A: [], B: [] };
    renderTables();
    hideError();
    $('#results').hidden = true;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // ---- 批次文件导入 ----
  const fileInput = $('#batch-file');
  const dropZone = $('#file-drop');
  $('#btn-pick-file').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropZone.addEventListener('click', (e) => {
    // 点在内部按钮上时由按钮自己的监听处理，避免弹两次文件框
    if (e.target.closest('#btn-pick-file')) return;
    fileInput.click();
  });
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    if (f) handleFileSelected(f);
  });
  ['dragenter', 'dragover'].forEach((ev) =>
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    }));
  ['dragleave', 'dragend', 'drop'].forEach((ev) =>
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
    }));
  dropZone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFileSelected(f);
  });
  $('#btn-file-run').addEventListener('click', runFileSimulation);
  $('#btn-file-clear').addEventListener('click', clearSelectedFile);

  $$('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
    const p = btn.dataset.add;
    state.frames[p].push({ id: ++state.uid, t: '', len: '1500', crc: true });
    renderTables(p);
    const input = $(`#tbody-${p} tr:last-child input[data-field="t"]`);
    if (input) input.focus();
  }));

  for (const p of ['A', 'B']) {
    const tbody = $(`#tbody-${p}`);
    const syncFromEvent = (e) => {
      const tr = e.target.closest('tr');
      if (!tr) return;
      const idx = Number(tr.dataset.idx);
      const field = e.target.dataset.field;
      const row = state.frames[p][idx];
      if (!row || !field) return;
      if (field === 'crc') {
        row.crc = e.target.value === 'true';
        e.target.classList.toggle('ok', row.crc);
        e.target.classList.toggle('bad', !row.crc);
      } else {
        row[field] = e.target.value;
      }
    };
    tbody.addEventListener('input', syncFromEvent);
    tbody.addEventListener('change', syncFromEvent);
    tbody.addEventListener('click', (e) => {
      const del = e.target.closest('[data-del]');
      if (!del) return;
      const idx = Number(del.dataset.idx);
      state.frames[p].splice(idx, 1);
      renderTables(p);
    });
  }

  $('#mode-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab || !lastResult) return;
    renderDetail(tab.dataset.mode);
  });

  // 分页器事件委托：表格与分页条随 renderDetail 重建，监听器挂在持久的 #tab-panel
  $('#tab-panel').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page]');
    if (!btn || !lastResult) return;
    const total = lastResult.results[activeMode].frames.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const cur = Number(detailPage[activeMode]) || 1;
    let p = cur;
    if (btn.dataset.page === 'first') p = 1;
    else if (btn.dataset.page === 'prev') p = cur - 1;
    else if (btn.dataset.page === 'next') p = cur + 1;
    else if (btn.dataset.page === 'last') p = pages;
    detailPage[activeMode] = Math.min(Math.max(1, p), pages);
    renderDetailTable();
  });
  $('#tab-panel').addEventListener('change', (e) => {
    const sel = e.target.closest('#page-size');
    if (!sel) return;
    pageSize = Number(sel.value) || 100;
    detailPage[activeMode] = 1;
    renderDetailTable();
  });

  for (const id of ['rate-a', 'rate-b', 'rate-e', 'slots']) {
    $(`#${id}`).addEventListener('input', () => {
      state.rates.a = $('#rate-a').value;
      state.rates.b = $('#rate-b').value;
      state.rates.e = $('#rate-e').value;
      state.slots = $('#slots').value;
    });
  }
  $$('input[name="policy"]').forEach((r) => r.addEventListener('change', () => {
    state.policy = r.value;
  }));
}

async function init() {
  wireEvents();
  renderTables();
  try {
    const resp = await fetch('/api/sample');
    if (resp.ok) {
      const sample = await resp.json();
      loadSample(sample);
    }
  } catch (_) {
    /* 离线/直开场景：保留空表，用户可手动添加 */
  }
  // 打开页面即按样例跑一遍，结果直接可见
  await runSimulation({ scroll: !initialRunDone });
  initialRunDone = true;
}

init();
