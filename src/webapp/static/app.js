/* 智学引擎 · 研读台主脚本 (study.html): 文章加载渲染 + 划词翻译/笔记 + 浏览器朗读
   (Web Speech API speechSynthesis: 单词/划句/全文逐段朗读, onboundary 驱动进度
   与当前段高亮) + 音色与语速选择 */
"use strict";
/* ================= 工具 ================= */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cleanTok = t => t.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
let toastTimer = null;
function toast(msg, err){
  const t = $('#toast');
  t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.className = '', 2600);
}
async function api(path, body){
  const r = await fetch(path, body ? {method:'POST',
    headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)} : undefined);
  if(!r.ok){ const e = await r.json().catch(() => ({})); throw new Error(e.detail || ('HTTP ' + r.status)); }
  return r.json();
}

/* ================= 全局状态 ================= */
/* localStorage 在"阻止 Cookie"等隐私配置下会抛 SecurityError, 统一走安全封装 */
const store = {
  get(k, d){ try{ return localStorage.getItem(k) ?? d; }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, v); }catch(e){} },
};
const state = {
  articles: [], fileName: null, article: null,
  voice: store.get('ep_voice', ''),               // 存音色名; 旧 edge-tts 名启动时迁移
  voiceObj: null,                                 // SpeechSynthesisVoice 对象
  speed: parseFloat(store.get('ep_speed', '1')) || 1,
  trans: store.get('ep_trans', '1') === '1',      // 划词划句翻译开关
  notes: [],
};
let allSess = 0;              // 全文播放会话号: 停止/切换使循环作废
let playAllActive = false;    // 播放全文模式
let playPaused = false;       // 全文暂停态 (speechSynthesis.pause/resume)
let playPara = 0;             // 全文模式当前段落下标
let curChar = 0, curTotal = 1;// 当前段已读/总字符 (onboundary 驱动进度条)
let progDragging = false;

/* ================= 语音合成核心 ================= */
function stopAudio(){
  allSess++;                            // 作废在途全文循环
  if(speechSynthesis.paused) speechSynthesis.resume();
  notifyResume();                       // 释放可能在 waitResume 挂起的循环 (idempotent)
  speechSynthesis.cancel();
}

/* 全文循环在暂停期间的挂起闸门: 超时兜底误判"段已播完"时, 循环停在这里
   而不是把剩余段落瞬间入队 (暂停中 speak 只入队不播放, 会级联假完成) */
let resumeWaiter = null, resumeDone = null;
function waitResume(){
  if(!playPaused) return Promise.resolve();
  if(!resumeWaiter) resumeWaiter = new Promise(r => { resumeDone = r; });
  return resumeWaiter;
}
function notifyResume(){
  playPaused = false;
  if(resumeDone){ const r = resumeDone; resumeWaiter = null; resumeDone = null; r(); }
}

let curU = null;      // 当前utterance (onboundary 归属校验: 排队中旧段的迟到boundary不作数)

/* 朗读一段文本; promise 在播完/被停止(canceled)/出错/超时兜底时 resolve */
function speak(text){
  return new Promise(resolve => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    if(state.voiceObj) u.voice = state.voiceObj;
    u.rate = Math.min(2, Math.max(0.5, state.speed));
    curU = u;
    // 超时兜底: Chrome 对排队即被 cancel 的 utterance 有漏发事件的已知缺陷。
    // 到点先 cancel (清队列, 强制状态归零) 再 resolve, 防旧段仍在播时下段排队级联
    const words = text.split(/\s+/).length;
    const est = Math.max(8000, (6000 + words * 600 / Math.max(0.5, u.rate)) | 0);
    const tm = setTimeout(() => {
      if(speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
      done();
    }, est);
    function done(){
      clearTimeout(tm);
      u.onend = u.onerror = u.onboundary = null;
      if(curU === u) curU = null;
      resolve();
    }
    u.onend = done;
    u.onerror = e => {
      if(e.error !== 'interrupted' && e.error !== 'canceled')
        toast('朗读失败: ' + (e.error || ''), true);
      done();
    };
    u.onboundary = e => {               // 词边界: 驱动全文进度条平滑前进
      if(playAllActive && curU === u){
        curChar = e.charIndex || 0;
        curTotal = Math.max(1, text.length);
        updateProgressBar();
      }
    };
    speechSynthesis.speak(u);
  });
}

/* 播放全文时高亮当前段落 */
function markPara(p){
  document.querySelectorAll('.para.cur').forEach(el => el.classList.remove('cur'));
  if(p == null) return;
  const el = document.querySelector(`.para[data-idx="${p}"]`);
  if(el) el.classList.add('cur');
}

/* 划词/划句朗读: 浏览器本地合成, 零延迟无网络; 打断全文播放 */
async function playSnippet(text){
  playAllActive = false; updatePlayAllBtn();
  stopAudio();
  try{
    await speak(text);
    if(!playAllActive) markPara(null);   // 期间已切到全文播放时, 别抹掉段落高亮
  }catch(e){ toast('播放失败: ' + e.message, true); }
}

/* 播放全文按钮: SVG 图标(播放/暂停), 尺寸大于旧文本字形 */
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M6 6h12v12H6z"/></svg>';
const ICON_MARK = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';

function updatePlayAllBtn(){
  const b = $('#playAllBtn');
  if(!b) return;
  b.innerHTML = (playAllActive && !playPaused) ? ICON_PAUSE : ICON_PLAY;
  b.classList.toggle('active', playAllActive);
  b.title = !playAllActive ? '播放全文' : (playPaused ? '继续播放' : '暂停');
  const s = $('#playStopBtn');
  if(s){ s.innerHTML = ICON_STOP; s.style.display = playAllActive ? 'inline-flex' : 'none'; }
  updateProgressBar();          // 停止时顺带隐藏进度条
}
updatePlayAllBtn();

/* 播放进度条: (当前段下标 + 段内已读字符比例) / 总段数, onboundary 实时驱动 */
function updateProgressBar(){
  const bar = $('#playProg');
  if(!bar) return;
  if(!playAllActive){ bar.style.display = 'none'; return; }
  bar.style.display = 'block';
  if(progDragging) return;                        // 拖拽中视觉由指针事件驱动
  const n = state.article ? state.article.content.length : 0;
  if(!n) return;
  const frac = Math.min(1, (playPara + Math.min(1, curChar / Math.max(1, curTotal))) / n);
  bar.firstElementChild.style.width = (frac * 100).toFixed(2) + '%';
}

/* 点击/拖拽进度条跳段: 朗读按段落推进, seek 即跳到目标段重新开始 */
function seekProg(frac){
  frac = Math.max(0, Math.min(1, frac));
  const n = state.article ? state.article.content.length : 0;
  if(!n || !playAllActive) return;
  const target = Math.min(n - 1, Math.floor(frac * n));
  if(target === playPara && !playPaused) return;
  stopAudio();                                    // 作废旧循环 + 停当前朗读
  playAllFrom(target);
}
(function setupProgSeek(){
  const bar = $('#playProg');
  bar.addEventListener('pointerdown', ev => {
    if(!playAllActive) return;
    ev.preventDefault();
    progDragging = true;
    bar.classList.add('drag');
    try{ bar.setPointerCapture(ev.pointerId); }catch(e){}
    const fracOf = e => {
      const r = bar.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    };
    const move = e => {
      bar.firstElementChild.style.width = (fracOf(e) * 100).toFixed(2) + '%';
    };
    const up = e => {
      progDragging = false;
      bar.classList.remove('drag');
      seekProg(fracOf(e));
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
})();

/* 全文朗读: 逐段 speak, 每段开始高亮; 会话号控制停止/切换作废 */
async function playAllFrom(startIdx){
  stopAudio();                          // 打断在播片段/旧全文 (叠加 utterance 会污染进度与高亮)
  const sess = ++allSess;
  playAllActive = true; playPaused = false; updatePlayAllBtn();
  try{
    const content = state.article ? state.article.content : [];
    for(let i = startIdx; i < content.length; i++){
      if(sess !== allSess) return;
      await waitResume();                 // 暂停中 (含超时兜底误判) 挂起, 恢复后再推进
      if(sess !== allSess) return;
      playPara = i;
      curChar = 0; curTotal = Math.max(1, content[i].length);
      markPara(i);
      updateProgressBar();
      await speak(content[i]);
    }
    if(sess === allSess) markPara(null);
  }finally{
    if(sess === allSess){                         // 非自然结束 (停止/切换) 由停止方复位
      playAllActive = false; playPaused = false; playPara = 0;
      updatePlayAllBtn();
    }
  }
}

$('#playAllBtn').onclick = () => {
  if(playAllActive){
    if(playPaused){                               // 暂停中 → 继续
      speechSynthesis.resume();
      notifyResume();                             // 释放 waitResume 挂起的循环
    }else{                                        // 播放中 → 暂停
      speechSynthesis.pause();
      playPaused = true;
    }
    updatePlayAllBtn();
    return;
  }
  playAllFrom(0);
};

/* 停止: 终止会话 (stopAudio 作废循环, 停止方自行复位 UI) */
$('#playStopBtn').onclick = () => {
  if(!playAllActive) return;
  playPaused = false;
  stopAudio();
  playAllActive = false; playPara = 0;
  markPara(null);
  updatePlayAllBtn();
};

/* ================= 顶栏音色 / 语速 ================= */
/* 浏览器音色列表 (英语); getVoices 首调常为空, onvoiceschanged 后重渲染 */
function enVoices(){
  return speechSynthesis.getVoices().filter(v => v.lang.toLowerCase().startsWith('en'));
}

function renderVoiceOptions(){
  const sel = $('#voiceSel');
  const vs = enVoices();
  if(!vs.length){
    sel.innerHTML = '<option value="">浏览器无英语音色</option>';
    return;
  }
  // 迁移: 旧版存的是 edge-tts 音色名 (如 en-US-EmmaNeural), 匹配不到就按偏好挑
  let cur = vs.find(v => v.name === state.voice);
  if(!cur){
    cur = vs.find(v => /Emma/i.test(v.name))
      || vs.find(v => /Google US English/i.test(v.name))
      || vs.find(v => /en-US/i.test(v.lang)) || vs[0];
    state.voice = cur.name;
    store.set('ep_voice', cur.name);
  }
  state.voiceObj = cur;
  sel.innerHTML = vs.map(v =>
    `<option value="${esc(v.name)}"${v === cur ? ' selected' : ''}>${esc(v.name.replace(/^(Microsoft|Google)\s+/, ''))}</option>`).join('');
  sel.onchange = () => {
    state.voice = sel.value;
    state.voiceObj = enVoices().find(v => v.name === sel.value) || null;
    store.set('ep_voice', state.voice);
    stopAudio();                                  // 作废全文循环 + 停当前朗读
    playAllActive = false; playPaused = false;
    markPara(null);
    updatePlayAllBtn();
  };
}
function initVoices(){
  renderVoiceOptions();                           // 先渲染已加载音色, 不阻塞页面
  speechSynthesis.onvoiceschanged = renderVoiceOptions;
}
$('#speedSel').onchange = () => {
  state.speed = parseFloat($('#speedSel').value) || 1;
  store.set('ep_speed', state.speed);
};

/* 划译开关: 关闭后点击/划选不再弹出翻译 (亮/暗两态) */
function renderTransBtn(){
  const b = $('#transBtn');
  b.innerHTML = ICON_MARK + '<span>划译</span>';
  b.classList.toggle('off', !state.trans);
}
$('#transBtn').onclick = () => {
  state.trans = !state.trans;
  store.set('ep_trans', state.trans ? '1' : '0');
  renderTransBtn();
  if(!state.trans) hidePopup();
};
renderTransBtn();

/* ================= 文章 ================= */
async function loadArticles(){
  const box = $('#articleList');
  try{
    state.articles = await (await fetch('/api/articles')).json();
  }catch(e){
    box.innerHTML = '<div class="h-empty">文章列表加载失败<br><button class="btn" id="artRetry" style="margin-top:8px">重试</button></div>';
    const btn = box.querySelector('#artRetry');
    if(btn) btn.onclick = loadArticles;
    return;
  }
  $('#artCount').textContent = state.articles.length;
  box.innerHTML = state.articles.map(a => `
    <div class="art-item${a.file_name === state.fileName ? ' active' : ''}" data-fn="${esc(a.file_name)}">
      <div class="t" title="${esc(a.file_name)}">${esc(a.file_name)}</div>
    </div>`).join('');
  box.querySelectorAll('.art-item').forEach(el =>
    el.onclick = () => loadArticle(el.dataset.fn));
}

async function loadArticle(fileName){
  stopAudio();                         // 作废全文循环 + 停当前朗读
  playAllActive = false; updatePlayAllBtn();
  hidePopup();
  try{
    const r = await fetch('/api/article/' + encodeURIComponent(fileName));
    if(!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    if(data.text == null) throw new Error('数据异常');
    state.fileName = fileName; state.article = {file_name: fileName, content: parseArticle(data.text)};
    renderArticle(); loadArticles();
    refreshDesignState();
    store.set('ep_last', fileName);
    return true;
  }catch(e){ toast('文章加载失败: ' + e.message, true); return false; }
}

/* ================= 学习完毕出题 ================= */
let designPoll = null;               // 出题状态轮询句柄

/* 按钮三态: designed=已学习完毕 (置灰, 一篇文章只学一次); running=后台出题中 (置灰);
   否则可点。 fileName 仅随 state 变化重写, 未被读取。 */
function setFinishBtn(running, designed, fileName){
  const b = $('#finishBtn');
  if(!b) return;
  b.disabled = running || designed;
  b.textContent = designed ? '✓ 已学习' : running ? '⏳ 出题中…' : '✓ 学习完毕';
  b.dataset.fn = fileName || '';
}

/* 查询当前文章出题状态: 在途则按钮置灰并轮询, 结束时提示结果 */
async function refreshDesignState(){
  const fileName = state.fileName;
  if(!fileName) return;
  try{
    const s = await (await fetch('/api/article/' + encodeURIComponent(fileName) + '/design-status')).json();
    setFinishBtn(s.running, s.designed, fileName);
    if(designPoll) clearInterval(designPoll);
    designPoll = null;
    if(!s.running) return;
    designPoll = setInterval(async () => {
      try{
        const st = await (await fetch('/api/article/' + encodeURIComponent(fileName) + '/design-status')).json();
        if(!st.running){
          clearInterval(designPoll); designPoll = null;
          if(state.fileName === fileName) setFinishBtn(false, st.designed, fileName);
          toast(st.designed ? '本篇文章考题已生成 ✓' : '出题结束但题库未见题目, 可重试', !st.designed);
        }
      }catch(e){ clearInterval(designPoll); designPoll = null; }
    }, 20000);
  }catch(e){
    // 拉取失败: 清掉旧轮询并把按钮恢复可点, 不留卡死界面; 若实际已学习完毕,
    // 重复点击会被服务端 409 拒绝, 无副作用
    if(designPoll){ clearInterval(designPoll); designPoll = null; }
    setFinishBtn(false, false, fileName);
  }
}

async function finishLearn(){
  const fileName = state.fileName;
  if(!fileName) return toast('请先选择一篇文章', true);
  const btn = $('#finishBtn');
  btn.disabled = true;
  try{
    const r = await fetch('/api/article/' + encodeURIComponent(fileName) + '/finish', {method: 'POST'});
    if(!r.ok){
      let msg = 'HTTP ' + r.status;
      try{
        msg = (await r.json()).detail || msg;
      }catch(e2){}
      throw new Error(msg);
    }
    const d = await r.json();
    toast(d.state === 'running' ? '该文章已在后台出题中' : '已开始后台出题, 完成后可去复习页考试');
    refreshDesignState();
  }catch(e){
    toast('触发出题失败: ' + e.message, true);
    refreshDesignState();              // 重新同步按钮 (409=已学习完毕 → 置灰成"已学习")
  }
}
$('#finishBtn').onclick = finishLearn;

/* ================= 文章 ================= */
/* 原文 → 段落数组: 服务端只回原始文本 (不做任何格式化), 切段/清洗全在这里 —
   标题行 (#~######) 强制独立成段, 空行分段, 段内多行合并,
   行首 # 前缀与行内 markdown 标记 (` * _) 剥掉。
   content[0] 即标题 (渲染成 h1); 标题段留在数组里是为全文朗读分段对齐
   (starts 按下标对应), 渲染/进度估算/笔记定位共用同一份段落。 */
function cleanMdLine(line){
  return line.replace(/^\s{0,3}#{1,6}\s*/, '').replace(/[`*_]{1,3}/g, '').trim();
}
function parseArticle(text){
  const forced = String(text || '').replace(/^(\s{0,3}#{1,6}\s+.*)$/gm, '\n$1\n');
  const paras = [];
  for(const block of forced.trim().split(/\n\s*\n/)){
    if(!block.trim()) continue;
    const content = block.trim().split('\n').map(cleanMdLine).filter(Boolean).join(' ').trim();
    if(content) paras.push(content);
  }
  return paras;
}
function toks(p){
  return String(p || '').split(/\s+/).filter(Boolean);
}

function renderArticle(){
  const art = state.article;
  const view = $('#articleView');
  view.innerHTML = art.content.map((text, i) => {
    const tag = i === 0 ? 'h1' : 'p';                 // 段落 0 = 标题
    const toks_ = toks(text).map((t, k) =>
      `<span class="tok" data-i="${k}" data-p="${i}">${esc(t)}</span>`).join(' ');
    return `<${tag} class="para${i === 0 ? ' title' : ''}" data-idx="${i}">${toks_}</${tag}>`;
  }).join('');
}

/* ================= 划词 / 划句 弹窗 ================= */
const popup = $('#popup');
let popupCtx = null;

function selectionInfo(){
  const sel = window.getSelection();
  if(!sel || sel.isCollapsed) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if(!text) return null;
  const nodeOf = n => (n.nodeType === 1 ? n : n.parentElement);
  const a = nodeOf(sel.anchorNode), f = nodeOf(sel.focusNode);
  const at = a && a.closest('.tok'), ft = f && f.closest('.tok');
  if(!at || !ft) return null;
  const pa = at.closest('.para'), pf = ft.closest('.para');
  if(!pa || !pf || pa.dataset.idx !== pf.dataset.idx){ toast('请选择同一段落内的文本'); return null; }
  const i0 = +at.dataset.i, i1 = +ft.dataset.i;
  return {para: +pa.dataset.idx, t0: Math.min(i0, i1), t1: Math.max(i0, i1), text};
}

function showPopup(mode, info, x, y){
  popupCtx = {mode, ...info, trans: '', phon: ''};
  popup.innerHTML = `
    <div class="pp-head"><span class="pp-text">${esc(info.text)}${mode === 'word'
      ? '<span class="pp-phon" id="ppPhon"></span>' : ''}</span>
      <button class="pp-close" title="关闭">✕</button></div>
    <div class="pp-trans" id="ppTrans"><span style="color:var(--dim)">⏳ 查询中…</span></div>
    <div class="pp-actions">
      <button class="btn" id="ppPlay">▶ 播放</button>
      <button class="btn primary" id="ppAdd" title="加入笔记(原文+翻译)">＋ 笔记</button>
      <button class="btn" id="ppRemark" title="写一条备注加入笔记">✎ 备注</button>
    </div>
    <div class="pp-note hidden" id="ppNoteBox">
      <textarea id="ppNoteText" placeholder="补充这个${mode === 'word' ? '词' : '句'}的备注…"></textarea>
      <button class="btn primary" id="ppSave">保存</button>
    </div>`;
  popup.classList.add('show');
  const place = () => {
    const r = popup.getBoundingClientRect();
    popup.style.left = Math.max(12, Math.min(x, innerWidth - r.width - 12)) + 'px';
    popup.style.top = Math.max(12, Math.min(y + 14, innerHeight - r.height - 12)) + 'px';
  };
  place();
  popupCtx.reposition = place;
  popup.querySelector('.pp-close').onclick = hidePopup;
  $('#ppPlay').onclick = () => {
    if(!popupCtx) return;
    const {text} = popupCtx;
    playAllActive = false; updatePlayAllBtn(); stopAudio();
    playSnippet(text);            // 弹窗保持常驻, 便于接着点笔记/备注
  };
  $('#ppAdd').onclick = addNote;
  $('#ppRemark').onclick = () => {
    $('#ppNoteBox').classList.toggle('hidden');
    $('#ppNoteText').focus();
    if(popupCtx && popupCtx.reposition) popupCtx.reposition();   // 展开后重新定位, 防止底部越界
  };
  $('#ppSave').onclick = saveNote;
  if(mode === 'word') dictFor(info);      // 单词: 词典(音标+多词义)
  else translateFor(info);                // 句子: 翻译
}

/* 单词词典查询: 音标 + 多条词义; 词义列表替代单条翻译 */
async function dictFor(info){
  try{
    const d = await api('/api/dict?text=' + encodeURIComponent(info.text));
    if(!popupCtx || popupCtx.text !== info.text) return;
    popupCtx.phon = d.phonetic || '';
    popupCtx.senses = d.senses || [];
    popupCtx.trans = popupCtx.senses.slice(0, 2).join(' / ');   // 入笔记的释义串
    const el = $('#ppPhon');
    if(el) el.textContent = popupCtx.phon;
    const box = $('#ppTrans');
    if(box) box.innerHTML = popupCtx.senses.length
      ? popupCtx.senses.map(s => `<div class="pp-sense">${esc(s)}</div>`).join('')
      : '<span style="color:var(--dim)">未查到词义</span>';
  }catch(e){
    if(!popupCtx || popupCtx.text !== info.text) return;
    const box = $('#ppTrans');
    if(box) box.innerHTML = `<span style="color:var(--err)">查询失败: ${esc(e.message)}</span>`;
  }
}

/* 划句翻译: 浏览器直调公共翻译源 (google gtx / MyMemory 均开 CORS),
   依次回退; 会话缓存键=text, 离开页面即释放。词典仍走服务端 /api/dict
   (有道 jsonapi 不开 CORS, JS 直调会被浏览器拦截)。 */
const transCache = new Map();

async function fetchTranslation(text){
  const res = await fetch('https://translate.googleapis.com/translate_a/single'
    + `?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`);
  if(!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const out = (data[0] || []).map(seg => (seg && seg[0]) || '').join('').trim();
  if(!out) throw new Error('empty');
  return out;
}

async function fetchTranslationMM(text){
  const parts = [];
  let cur = '';
  for(const seg of text.split(/(?<=[.!?;])\s+/)){          // 按句边界贪心分段 (MyMemory 长度受限)
    if(cur && (cur + ' ' + seg).length > 420){ parts.push(cur); cur = seg; }
    else cur = cur ? cur + ' ' + seg : seg;
  }
  if(cur) parts.push(cur);
  const outs = [];
  for(const part of parts){
    const res = await fetch('https://api.mymemory.translated.net/get'
      + `?q=${encodeURIComponent(part)}&langpair=en|zh-CN`);
    if(!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if(d.responseStatus === 200 && d.responseData && d.responseData.translatedText)
      outs.push(d.responseData.translatedText);
    else throw new Error('incomplete');
  }
  return outs.join(' ').trim();
}

async function translateFor(info){
  const render = trans => {
    if(!popupCtx || popupCtx.text !== info.text) return;   // 弹窗已切换/关闭
    popupCtx.trans = trans;
    const box = $('#ppTrans');
    if(box) box.textContent = trans;
  };
  if(transCache.has(info.text)){ render(transCache.get(info.text)); return; }
  const box = $('#ppTrans');
  try{
    let trans;
    try{
      trans = await fetchTranslation(info.text);           // 1) google gtx
    }catch(e1){
      trans = await fetchTranslationMM(info.text);         // 2) MyMemory 分段
    }
    transCache.set(info.text, trans);
    render(trans);
  }catch(e){
    if(!popupCtx || popupCtx.text !== info.text) return;   // 弹窗已切换/关闭
    if(box) box.innerHTML = `<span style="color:var(--err)">翻译失败: ${esc(e.message)}</span>`;
  }
}

/* 组装加入笔记的请求体 (定位不落库: 前端按文本搜索) */
function notePayload(note){
  return {article_id: state.fileName, text: popupCtx.text, note,
    translation: popupCtx.trans || '', phonetic: popupCtx.phon || ''};
}

/* ＋ 笔记: 一键把原文+当前翻译收进笔记 (翻译未返回时先存原文, 之后可再＋补全) */
async function addNote(){
  const ctx = popupCtx;
  if(!ctx) return;
  try{
    await api('/api/notes', notePayload(''));
    if(popupCtx !== ctx) return;          // 弹窗已切换: 不动新弹窗的按钮
    const b = $('#ppAdd');
    if(b){ b.textContent = '✓ 已在笔记'; b.disabled = true; }
    toast('已加入笔记 ✓');
    loadNotes();
  }catch(e){ toast('加入笔记失败: ' + e.message, true); }
}

/* ✎ 备注: 带自定义备注加入/更新笔记 */
async function saveNote(){
  const note = $('#ppNoteText').value.trim();
  const ctx = popupCtx;
  if(!note){ toast('备注内容为空', true); return; }
  try{
    await api('/api/notes', notePayload(note));
    if(popupCtx !== ctx) return;
    toast('已加入笔记 ✓');
    $('#ppNoteBox').classList.add('hidden');
    $('#ppNoteText').value = '';
    loadNotes();
  }catch(e){ toast('保存失败: ' + e.message, true); }
}

function hidePopup(){ popup.classList.remove('show'); popupCtx = null; }

/* ================= 笔记 ================= */
async function loadNotes(){
  try{
    state.notes = await (await fetch('/api/notes')).json();
    renderNotes();
  }catch(e){ /* 忽略 */ }
}

function renderNotes(){
  const box = $('#noteList');
  const ns = state.notes;
  const cnt = $('#noteCount');
  if(cnt) cnt.textContent = ns.length;
  if(!ns.length){ box.innerHTML = '<div class="h-empty">暂无笔记</div>'; return; }
  box.innerHTML = ns.map(n => `
    <div class="h-item" data-id="${n.id}"
        data-art="${esc(n.article_id)}" data-text="${esc(n.text)}">
      <div class="h-top"><span class="h-src" title="${esc(n.text)}">${esc(n.text)}</span>
        <span class="h-time">${esc((n.created_at || '').slice(5, 16))}</span>
        <span class="h-act"><button class="play" title="定位并播放">▶</button><button class="del" title="删除">✕</button></span></div>
      ${n.phonetic ? `<div class="h-phon">${esc(n.phonetic)}</div>` : ''}
      ${n.translation ? `<div class="h-res">${esc(n.translation)}</div>` : ''}
      ${n.note ? `<div class="h-res note">${esc(n.note)}</div>` : ''}
    </div>`).join('');

  box.querySelectorAll('.h-item').forEach(el => {
    const info = {article_id: el.dataset.art, text: el.dataset.text, id: +el.dataset.id};
    el.onclick = e => {
      if(e.target.closest('button')) return;
      jumpTo(info, false);
    };
    el.querySelector('.play').onclick = () => {
      playAllActive = false;
      stopAudio();                        // 先真停全文音频, 防幽灵播放/失败路径失控
      updatePlayAllBtn();
      jumpTo(info, true);
    };
    el.querySelector('.del').onclick = async () => {
      try{
        const r = await fetch('/api/notes/' + info.id, {method: 'DELETE'});
        if(!r.ok) throw new Error('HTTP ' + r.status);
      }catch(e){ toast('删除失败: ' + e.message, true); }
      loadNotes();
    };
  });
}

/* 笔记定位: 在当前文章切词序列里搜索笔记原文 (位置不落库, 前端文本搜索)。
   双侧归一到"仅字母/数字/'的词序列", 标点差异不影响匹配; 返回 {para, t0, t1} 或 null */
function locateText(text){
  const simp = s => (String(s).toLowerCase().match(/[\p{L}\p{N}']+/gu) || []).join(' ');
  const target = simp(text);
  if(!target) return null;
  for(let i = 0; i < (state.article ? state.article.content.length : 0); i++){
    const joined = state.article.content[i].split(/\s+/).map(t => simp(cleanTok(t))).join(' ');
    const pos = joined.indexOf(target);
    if(pos < 0) continue;
    const t0 = joined.slice(0, pos).split(' ').length - 1;
    return {para: i, t0, t1: t0 + target.split(' ').length - 1};
  }
  return null;
}

async function jumpTo(info, autoplay){
  if(info.article_id !== state.fileName){
    const ok = await loadArticle(info.article_id);
    if(!ok || state.fileName !== info.article_id) return;   // 加载失败或期间已切走
  }
  if(!state.article) return;
  const loc = locateText(info.text);
  if(!loc){
    $('#articleView').scrollTop = 0;
    if(autoplay) playSnippet(info.text);
    return;
  }
  const para = document.querySelector(`p.para[data-idx="${loc.para}"], h1.title[data-idx="${loc.para}"]`);
  if(para) para.scrollIntoView({block: 'center', behavior: 'smooth'});
  document.querySelectorAll('.tok.flash').forEach(el => el.classList.remove('flash'));
  for(let i = loc.t0; i <= Math.min(loc.t1, loc.t0 + 40); i++){
    const el = document.querySelector(`.tok[data-p="${loc.para}"][data-i="${i}"]`);
    if(el) el.classList.add('flash');
  }
  setTimeout(() => document.querySelectorAll('.tok.flash').forEach(el => el.classList.remove('flash')), 2600);
  if(autoplay) playSnippet(info.text);
}

/* ================= 交互事件 ================= */
const view = $('#articleView');

view.addEventListener('click', e => {
  const tok = e.target.closest('.tok');
  if(!tok || !state.article || !state.trans) return;
  if(!window.getSelection().isCollapsed) return;   // 拖选已在 mouseup 处理
  const word = cleanTok(tok.textContent);
  if(!word) return;
  showPopup('word', {text: word, para: +tok.dataset.p, t0: +tok.dataset.i, t1: +tok.dataset.i},
    e.clientX, e.clientY);
});

view.addEventListener('mouseup', e => {
  if(!state.article || !state.trans) return;
  const info = selectionInfo();
  if(!info) return;
  const sel = window.getSelection();
  const rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : {left: e.clientX, top: e.clientY, bottom: e.clientY};
  // 双击/拖选单个 token 也按"词"处理; 单词需清洗标点, 与单击行为真正一致
  if(info.t0 === info.t1){
    const w = cleanTok(info.text);
    if(w) info.text = w;
  }
  showPopup(info.t0 === info.t1 ? 'word' : 'sent', info, rect.left, rect.bottom);
});

document.addEventListener('mousedown', e => {
  if(popup.classList.contains('show') && !popup.contains(e.target) && !e.target.closest('.tok'))
    hidePopup();
});
document.addEventListener('keydown', e => { if(e.key === 'Escape') hidePopup(); });

/* ================= 可拖拽分栏 ================= */
/* 指针捕获实现: 拖到窗口外释放也不会残留监听; 左右联动约束, 中栏始终保留最小宽度 */
const cols = {left: 12.5, right: 25, minCenter: 22};
function setLeftWidth(pct){
  pct = Math.max(8, Math.min(40, pct));
  pct = Math.min(pct, 100 - cols.right - cols.minCenter);
  cols.left = pct;
  $('#leftPane').style.width = pct + '%';
}
function setRightWidth(pct){
  pct = Math.max(12, Math.min(45, pct));
  pct = Math.min(pct, 100 - cols.left - cols.minCenter);
  cols.right = pct;
  $('#rightPane').style.width = pct + '%';
}
function saveCols(){ store.set('ep_cols', JSON.stringify([cols.left, cols.right])); }
function setupSplitter(id, apply){
  const el = $(id);
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    try{ el.setPointerCapture(ev.pointerId); }catch(e){}
    const move = e => apply(e);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      saveCols();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}
setupSplitter('#splitL', e => {
  setLeftWidth((e.clientX - $('#main').getBoundingClientRect().left) / $('#main').clientWidth * 100);
});
setupSplitter('#splitR', e => {
  const rect = $('#main').getBoundingClientRect();
  setRightWidth((rect.right - e.clientX) / rect.width * 100);
});
(function restoreCols(){
  try{
    const [l, r] = JSON.parse(store.get('ep_cols', '[12.5,25]'));
    setRightWidth(Math.max(12, Math.min(45, r)));
    setLeftWidth(Math.max(8, Math.min(40, l)));
  }catch(e){}
})();

/* ================= 启动 ================= */
(async function init(){
  try{
    $('#speedSel').value = String(state.speed);
    await loadArticles();
    initVoices();
    loadNotes();
    const last = store.get('ep_last', null);
    const first = state.articles.find(a => a.file_name === last) || state.articles[0];
    if(first) loadArticle(first.file_name);
  }catch(e){ toast('初始化失败: ' + e.message, true); }
})();
