/* 智学引擎 · 首页: 仪表盘数据 + 大脑/立方体粒子特效叠加 + 趋势平滑曲线 */
'use strict';

const $ = id => document.getElementById(id);

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ---------- 特效叠加层: 上升微粒 + 环绕亮珠 (叠在高质静态图上营造"动态全息"感) ---------- */
function fxOverlay(cv, opts) {
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const rand = (n => () => (n = (n * 9301 + 49297) % 233280) / 233280)(opts.seed || 20260108);
  // 上升微粒: 在主体范围内缓缓上浮并闪烁
  const dust = Array.from({length: opts.dust || 22}, () => ({
    x: W * 0.5 + (rand() - 0.5) * W * 0.72, y: rand() * H * 0.9,
    v: 0.12 + rand() * 0.35, s: 0.8 + rand() * 1.6, a: 0.10 + rand() * 0.28, p: rand() * Math.PI * 2}));
  // 环绕亮珠: 沿椭圆轨道绕主体运行
  const beads = Array.from({length: opts.beads || 4}, (_, i) => ({
    rx: W * (0.36 + 0.05 * (i % 2)), ry: H * (0.30 + 0.05 * (i % 3)),
    sp: (i % 2 ? -1 : 1) * (0.35 + 0.12 * i), ph: i * 1.7, tilt: (rand() - 0.5) * 0.35}));
  let t = 0;
  function frame() {
    t += 0.016;
    ctx.clearRect(0, 0, W, H);
    for (const d of dust) {
      d.y -= d.v;
      if (d.y < H * 0.04) { d.y = H * 0.92; d.x = W * 0.5 + (Math.random() - 0.5) * W * 0.72; }
      const tw = 0.6 + 0.4 * Math.sin(t * 2.2 + d.p);
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.s * tw, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(130,225,255,${d.a * tw})`;
      ctx.fill();
    }
    for (const b of beads) {
      const ang = t * b.sp + b.ph;
      const bx = W * 0.5 + Math.cos(ang) * b.rx;
      const by = H * 0.48 + Math.sin(ang) * b.ry + Math.sin(ang * 2) * b.tilt * 30;
      ctx.beginPath();
      ctx.arc(bx, by, 2.6, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(160,240,255,.95)';
      ctx.shadowColor = '#67e8f9';
      ctx.shadowBlur = 13;
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    requestAnimationFrame(frame);
  }
  frame();
}

/* ---------- 趋势平滑曲线 (catmull-rom 转 bezier, 面积渐变 + 数据点 + 末端徽标) ---------- */
function smoothPath(pts) {
  if (pts.length < 2) return '';
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i],
          p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

function drawTrend(data) {
  const svg = $('trendSvg');
  const W = 640, H = 210, PL = 40, PR = 34, PT = 22, PB = 30;
  const iw = W - PL - PR, ih = H - PT - PB;
  const max = Math.max(3, ...data.map(d => d.count));
  // 刻度取值: 小数值用整数刻度避免四舍五入后重复 (如 3/2/2/1)
  const ticks = max <= 6
    ? Array.from({length: max}, (_, i) => i + 1)
    : [0.25, 0.5, 0.75, 1].map(f => Math.round(max * f));
  const x = i => PL + (iw * i) / Math.max(1, data.length - 1);
  const y = v => PT + ih - (ih * v) / max;
  const pts = data.map((d, i) => [x(i), y(d.count)]);
  const curve = smoothPath(pts);
  const area = curve
    ? `<path d="${curve}L${pts[pts.length - 1][0].toFixed(1)},${PT + ih}L${PL},${PT + ih}Z"
         fill="url(#tGrad)" opacity=".28"/>` : '';
  const line = curve
    ? `<path d="${curve}" fill="none" stroke="#22d3ee" stroke-width="2.4" stroke-linecap="round"
         style="filter:drop-shadow(0 0 6px rgba(34,211,238,.7))"/>` : '';
  const dots = pts.map(p => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}"
      r="3" fill="#8ff0ff" stroke="#22d3ee" stroke-width="1.4"/>`).join('');
  // 末端徽标: 最新一天的复习次数
  const last = data[data.length - 1] || {count: 0};
  const lx = pts.length ? pts[pts.length - 1][0] : PL;
  const ly = pts.length ? pts[pts.length - 1][1] : PT + ih;
  const badge = `<g><rect x="${(lx - 17).toFixed(1)}" y="${(ly - 24).toFixed(1)}" width="34" height="17"
      rx="4" fill="rgba(34,120,255,.9)" stroke="#67e8f9" stroke-width=".8"/>
      <text x="${lx.toFixed(1)}" y="${(ly - 11.5).toFixed(1)}" fill="#eaf6ff" font-size="10.5"
        font-weight="600" text-anchor="middle">${last.count}</text></g>`;
  const step = Math.max(1, Math.round(data.length / 7));
  const labels = data.map((d, i) =>
    (i % step === 0 || i === data.length - 1)
      ? `<text x="${x(i).toFixed(1)}" y="${H - 9}" fill="#6d87ab" font-size="10.5"
           text-anchor="middle">${d.date.slice(5)}</text>` : '').join('');
  const grid = ticks.map(v => {
    const gy = y(v).toFixed(1);
    return `<line x1="${PL}" x2="${W - PR}" y1="${gy}" y2="${gy}"
      stroke="rgba(70,150,255,.12)" stroke-width="1"/>
      <text x="${PL - 7}" y="${+gy + 3.5}" fill="#6d87ab" font-size="10"
        text-anchor="end">${v}</text>`;
  }).join('');
  svg.innerHTML = `<defs>
      <linearGradient id="tGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#3b82f6" stop-opacity=".8"/>
        <stop offset="100%" stop-color="#3b82f6" stop-opacity="0"/>
      </linearGradient></defs>
    ${grid}${area}${line}${dots}${badge}${labels}`;
}

/* ---------- 数据加载 ---------- */
const ICO_BOOK = '<svg class="ico"><use href="#i-book"/></svg>';
const ICO_REFRESH = '<svg class="ico"><use href="#i-refresh"/></svg>';
const LC_CIRCLE = '<span class="lc"><svg class="ico"><use href="#i-circle"/></svg></span>';
const LC_CHECK = '<span class="lc done"><svg class="ico"><use href="#i-check"/></svg></span>';

let TREND = [];                    // 近 30 天全量; 视图窗口取末段
let trendDays = 7;                 // 当前选中窗口: 轮询重绘时保持用户选择

const trendSlice = () => trendDays === 0 || trendDays >= TREND.length ? TREND : TREND.slice(-trendDays);

function renderLists(s) {
  const learn = $('learnList'), review = $('reviewList');
  if (!s.pending_learn.length) {
    learn.innerHTML = '<div class="l-empty">暂无新知识点</div>';
  } else {
    learn.innerHTML = s.pending_learn.map(a => `
      <div class="l-item" onclick="location.href='/review'">${LC_CIRCLE}
        <div class="nm">${esc(a.name)}</div>
        <span class="badge">新知识 ${a.count}</span><i class="l-chev">›</i></div>`).join('');
  }
  if (!s.pending_review.length) {
    review.innerHTML = '<div class="l-empty">暂无到期复习</div>';
  } else {
    review.innerHTML = s.pending_review.map(a => `
      <div class="l-item" onclick="location.href='/review'">${LC_CHECK}
        <div class="nm">${esc(a.name)}</div>
        <span class="badge p">今日复习 ${a.count}</span><i class="l-chev">›</i></div>`).join('');
  }
}

async function loadStats() {
  let s;
  try {
    const r = await fetch('/api/stats');
    s = await r.json();
  } catch (e) { return; }
  $('streakText').textContent = `连续学习 ${s.streak} 天`;
  $('todayChipText').textContent = `今日复习 ${s.today_reviews} 次`;
  $('ringPct').textContent = s.progress + '%';
  const C = 2 * Math.PI * 50;
  $('ringFg').style.strokeDashoffset = C * (1 - s.progress / 100);
  // 三行统计: 数字 + 按占总题数比例填充的进度条
  const total = Math.max(1, s.question_count);
  $('stMastered').textContent = s.mastered_question;
  $('stFresh').textContent = s.new_question_count;
  $('stDue').textContent = s.review_question_count;
  $('barMastered').style.width = Math.min(100, s.mastered_question / total * 100) + '%';
  $('barFresh').style.width = Math.min(100, s.new_question_count / total * 100) + '%';
  $('barDue').style.width = Math.min(100, s.review_question_count / total * 100) + '%';
  TREND = s.review_counts;
  drawTrend(trendSlice());
  renderLists(s);
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
}

/* ---------- init ---------- */
$('trendTabs').addEventListener('click', e => {
  const b = e.target.closest('.tab');
  if (!b) return;
  document.querySelectorAll('#trendTabs .tab').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  trendDays = +b.dataset.days;
  drawTrend(trendSlice());
});
document.querySelectorAll('[data-todo]').forEach(el =>
  el.addEventListener('click', () => toast('该模块建设中, 敬请期待')));

fxOverlay($('brainFx'), {seed: 20260108, dust: 26, beads: 4});
fxOverlay($('cubeFx'), {seed: 20260218, dust: 16, beads: 3});
loadStats();
setInterval(loadStats, 30000);
