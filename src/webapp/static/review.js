/* 复习考试: 就绪 → 单题语音作答+现场评分 → 收卷同步阅卷出结果
   语音识别在浏览器侧完成 (Web Speech API, 需 Chrome/Edge); 作答/评分前端本地持有,
   收卷时随 /api/exam/finish 一次性传回, 服务端判分+FSRS 后返回完整结果 (无会话状态) */
'use strict';

const $ = id => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const REC_MAX_MS = 60000;
const RATE_META = [
  {r: 1, name: 'Again', zh: '忘记'}, {r: 2, name: 'Hard', zh: '困难'},
  {r: 3, name: 'Good', zh: '良好'}, {r: 4, name: 'Easy', zh: '轻松'},
];

const st = {
  phase: 'ready', questions: [], idx: 0,
  rec: null, recognizing: false, stopping: false, transcript: '',
  base: '',                    // 续听前已定稿文本 (Chrome 重启识别后 results 不含历史)
  fatal: '', errStreak: 0,
  startedAt: 0, timerTm: 0,
  submitting: false, rating: false, micLock: false,
};

function show(sec) {
  for (const s of ['stReady', 'stExam', 'stResult'])
    $(s).classList.add('hidden');
  $(sec).classList.remove('hidden');
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
}

/* ================= 1. 就绪 ================= */
function goReady() {
  show('stReady');
}

$('btnStart').addEventListener('click', async () => {
  $('btnStart').disabled = true;
  try {
    const s = await (await fetch('/api/review/session', {method: 'POST'})).json();
    if (s.detail) { alert(s.detail); return; }
    st.questions = s.questions.map(q => ({id: q.id, question: q.question, reply: null, rated: null}));
    st.idx = 0;
    st.phase = 'exam';
    show('stExam');
    renderQuestion();
  } catch (e) {
    alert('创建考试失败: ' + e.message);
  } finally {
    $('btnStart').disabled = false;
  }
});

/* ================= 2. 考试: 单题 + 实时录音 + 现场评分 ================= */
function renderQuestion() {
  const q = st.questions[st.idx];
  const n = st.questions.length;
  $('qIdx').textContent = `${st.idx + 1} / ${n}`;
  $('qBar').style.width = (st.idx / n * 100) + '%';
  $('qText').textContent = q.question;
  $('btnQSay').disabled = false;
  $('btnSkip').classList.remove('hidden');
  $('ratePanel').classList.add('hidden');
  $('micBtn').classList.remove('rec');
  $('micBtn').disabled = false;
  $('micLabel').textContent = '点击开始作答';
  $('recTime').classList.add('hidden');
  setLive('');
}

$('btnQSay').addEventListener('click', () => {
  const q = st.questions[st.idx];
  speak(q.question, $('btnQSay'));
});

/* --- 浏览器 TTS: 朗读题目/答案 (Web Speech API, 零延迟无网络)
       沿用研读台选的音色 (localStorage ep_voice) 与语速 (ep_speed) --- */
function lsGet(k) {
  try { return localStorage.getItem(k); } catch (e) { return null; }  // 隐私模式可能抛错
}

function speak(text, btn) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  const vname = lsGet('ep_voice');
  if (vname) u.voice = speechSynthesis.getVoices().find(v => v.name === vname) || null;
  u.rate = Math.min(2, Math.max(0.5, parseFloat(lsGet('ep_speed') || '1') || 1));
  // 超时兜底: Chrome 有丢 end/error 事件的已知缺陷, 防按钮永久 disabled
  const words = text.split(/\s+/).length;
  const tm = setTimeout(restore, Math.max(8000, (6000 + words * 600) | 0));
  function restore() {
    clearTimeout(tm);
    u.onend = u.onerror = null;
    if (btn) btn.disabled = false;
  }
  if (btn) {
    btn.disabled = true;
    u.onend = u.onerror = restore;
  }
  speechSynthesis.speak(u);
}

/* --- 语音识别 (Web Speech API, 浏览器侧完成; 需 Chrome/Edge) --- */

function setLive(text) {
  const el = $('liveTxt');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function startRec() {
  if (!SR) { alert('本浏览器不支持网页语音识别, 请使用 Chrome / Edge'); return; }
  st.transcript = '';
  st.base = '';
  st.stopping = false;
  st.fatal = '';
  st.errStreak = 0;
  try {
    st.rec = new SR();
  } catch (e) {
    alert('无法启动语音识别: ' + e.message);
    return;
  }
  const rec = st.rec;
  rec.lang = 'en-US';
  rec.continuous = true;
  rec.interimResults = true;

  rec.onresult = e => {
    // 会话内全量重建 finals (幂等, 防 Chrome 迟到/重发重复) + 叠加续听前的 st.base
    const finals = [];
    for (let i = 0; i < e.results.length; i++)
      if (e.results[i].isFinal) finals.push(e.results[i][0].transcript.trim());
    st.transcript = (st.base + ' ' + finals.join(' ')).trim();
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++)
      if (!e.results[i].isFinal) interim += e.results[i][0].transcript;
    st.errStreak = 0;
    setLive((st.transcript + ' ' + interim).trim());
  };

  rec.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed')
      st.fatal = '麦克风权限被拒绝, 请在浏览器地址栏允许后重试';
    else if (e.error === 'audio-capture')
      st.fatal = '未检测到麦克风设备';
    else if (e.error === 'network') {
      st.errStreak++;
      if (st.errStreak >= 3) st.fatal = '识别服务连接失败 (Web Speech 需联网)';
    }
    // no-speech 等瞬时错误交给 onend 续听
  };

  rec.onend = () => {
    setLive(st.transcript);
    if (st.fatal) {                       // 致命错误: 复位重来, 绝不静默跳题
      const msg = st.fatal;
      st.fatal = '';
      resetMic();
      alert(msg);
      return;
    }
    if (!st.stopping && st.recognizing) {
      st.base = st.transcript;            // 续听会话是全新的, 先固化已定稿文本
      // Chrome 静音数秒会自动断流: 延迟续听 (同步 start 有 InvalidStateError 竞态)
      setTimeout(() => {
        if (st.stopping || !st.recognizing) return;
        try { rec.start(); } catch (e) { submitOrReset(); }
      }, 250);
      return;
    }
    st.recognizing = false;
    st.rec = null;
    if (st.stopping) submitOrReset();
  };

  try {
    rec.start();
    st.recognizing = true;
    st.startedAt = Date.now();
    $('micBtn').classList.add('rec');
    $('micLabel').textContent = '说完点麦克风提交';
    $('recTime').classList.remove('hidden');
    $('btnQSay').disabled = true;         // 识别中禁用题目朗读: 外放会被拾音污染作答
    tickTimer();
    st.timerTm = setTimeout(stopRec, REC_MAX_MS);
  } catch (e) {
    st.rec = null;
    st.recognizing = false;
    alert('无法访问麦克风: ' + e.message);
  }
}

/* 识别收尾: 有文本→提交作答; 空文本→复位重来 (不当跳题, 跳过请显式点按钮) */
function submitOrReset() {
  if (st.transcript) { submitAnswer(st.transcript); return; }
  resetMic();
  $('micLabel').textContent = '未识别到内容 · 可重新作答或跳过';
}

/* 复位麦克风区到初始态 */
function resetMic() {
  clearTimeout(st.timerTm);
  st.recognizing = false;
  st.rec = null;
  st.stopping = false;
  $('micBtn').classList.remove('rec');
  $('micBtn').disabled = false;
  $('micLabel').textContent = '点击开始作答';
  $('recTime').classList.add('hidden');
  $('btnQSay').disabled = false;
  setLive('');
}

function stopRec() {
  clearTimeout(st.timerTm);
  if (st.rec && st.recognizing) {
    st.stopping = true;
    $('micLabel').textContent = '提交中…';
    try {
      st.rec.stop();
    } catch (e) {
      // stop() 抛错 = 识别已 inactive (落在 250ms 续听空档): onend 不会再触发, 直接收尾
      submitOrReset();
    }
  }
}

function tickTimer() {
  const s = Math.floor((Date.now() - st.startedAt) / 1000);
  $('recTime').textContent =
    String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  if (st.recognizing)
    requestAnimationFrame(tickTimer);
}

$('micBtn').addEventListener('click', () => {
  if (st.submitting) return;
  if (st.recognizing) {                    // 已在识别: 点击 = 停止提交 (含刚 start 的快速停止)
    st.micLock = true;
    $('micBtn').disabled = true;
    stopRec();
    setTimeout(() => {
      st.micLock = false;
      // 提交/评分面板接管按钮态时不要抢着恢复 (防幽灵二次作答)
      if (st.phase === 'exam' && !st.submitting &&
          $('ratePanel').classList.contains('hidden'))
        $('micBtn').disabled = false;
    }, 700);
  } else if (!st.micLock) {                // 识别未在跑: 防双击连开两次 startRec
    st.micLock = true;
    setTimeout(() => { st.micLock = false; }, 700);
    startRec();
  }
});

/* --- 提交: 作答/评分记在本地题目上, 收卷时随 finish 一次性传回 --- */
$('btnSkip').addEventListener('click', () => submitAnswer(null));

function cancelRecording() {
  clearTimeout(st.timerTm);
  st.stopping = true;                    // onend 不再触发提交
  if (st.rec) {
    st.rec.onresult = st.rec.onerror = st.rec.onend = null;
    try { st.rec.stop(); } catch (e) {}
  }
  st.rec = null;
  st.recognizing = false;
  $('recTime').classList.add('hidden');
  setLive('');
}

function submitAnswer(reply) {
  if (st.submitting) return;
  st.submitting = true;
  cancelRecording();
  const q = st.questions[st.idx];
  const text = (reply || '').trim();
  q.reply = text || null;
  $('micLabel').textContent = text ? '已提交' : '已跳过';
  st.submitting = false;
  if (text) showRatePanel();        // 作答了 → 现场选回忆表现; 跳过 → 直接下一题
  else advance();
}

function showRatePanel() {
  $('micLabel').textContent = '作答完成 · 请选择回忆表现';
  $('rateBtns').innerHTML = RATE_META.map(m => `
    <button class="rate-btn r${m.r}" data-rate="${m.r}">
      <b>${m.name} · ${m.zh}</b>
    </button>`).join('');
  $('ratePanel').classList.remove('hidden');
}

$('rateBtns').addEventListener('click', e => {
  const b = e.target.closest('[data-rate]');
  if (b && !st.rating) chooseRating(+b.dataset.rate);
});

function chooseRating(rating) {
  st.rating = true;
  st.questions[st.idx].rated = rating;
  st.rating = false;
  advance();
}

function advance() {
  $('ratePanel').classList.add('hidden');
  $('btnSkip').disabled = false;
  st.idx += 1;
  if (st.idx >= st.questions.length) {
    $('qBar').style.width = '100%';
    st.phase = 'result';
    finishExam();                     // 收卷: 同步阅卷, 判完直接出结果
  } else {
    renderQuestion();
  }
}

/* ================= 3. 结果: 收卷同步阅卷 (判完返回) + 逐题详情 ================= */
async function finishExam() {
  show('stResult');
  $('judgeBar').style.width = '0%';
  $('resultSummary').textContent = 'AI 统一阅卷中… 请勿关闭页面';
  try {
    const r = await fetch('/api/exam/finish', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({items: st.questions.map(q =>
        ({id: q.id, reply: q.reply, rating: q.rated}))}),
    });
    if (!r.ok) throw new Error((await r.json()).detail || ('HTTP ' + r.status));
    renderResults(await r.json());          // {id: correct} (仅作答的题)
  } catch (e) {
    $('resultSummary').textContent = '阅卷失败: ' + e.message + ' (作答数据仅在前端, 刷新即丢失)';
  }
}

/* 判分结果与本地持有的题目/作答按 id 拼装; FSRS 计入在服务端完成, 界面不再展示 */
function renderResults(grades) {
  const answered = st.questions.filter(q => q.reply !== null).length;
  $('judgeBar').style.width = '100%';
  $('resultSummary').textContent =
    `共 ${st.questions.length} 题 · 已作答 ${answered} · AI 判分完成`;
  $('resultList').innerHTML = st.questions.map((q, ix) => {
    const graded = q.reply !== null;
    let chip;
    if (!graded) chip = `<span class="r-verdict none">⭘ 未作答</span>`;
    else chip = `<span class="r-verdict ${grades[q.id] ? 'ok' : 'bad'}">${grades[q.id] ? '✓ 回答正确' : '✗ 待加强'}</span>`;
    const reply = graded
      ? `<div class="r-row"><span class="r-label">你的回答</span>
           <div class="r-reply ${q.reply ? '' : 'empty'}">${esc(q.reply || '(无文本)')}</div></div>`
      : '';
    return `<div class="r-item">
      <div class="r-q">Q${ix + 1} · ${esc(q.question)}</div>
      ${chip}${reply}
    </div>`;
  }).join('');
  $('btnDone').textContent = '完成复习, 回首页';
}

$('btnDone').addEventListener('click', () => { location.href = '/'; });

/* boot */
goReady();
