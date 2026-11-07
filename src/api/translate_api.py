# -*- coding: utf-8 -*-
"""translate_api — 单词词典 (有道 jsonapi 主源 + dictionaryapi.dev 兜底音标)

词典走服务端代理 (有道 jsonapi 不开 CORS, 浏览器无法直调);
划句翻译在前端 JS 直调公共翻译源。
无本地状态; 词典结果由调用方 (webapp/routes_study.py) 持久缓存 words_dict 表。
"""
import re

import httpx
from urllib.parse import quote


# 单词词典查询 (对外入口): 有道为主源, dictionaryapi.dev 兜底音标。
# 输入: word — 待查英文单词 (不区分大小写, 内部统一转小写)
# 输出: {"phonetic": "/ipa/" 或 None, "senses": [词义…]} — 音标两侧补斜杠;
#       有道与 dictionaryapi.dev 均无结果时返回 None
def translate_word(word: str):
    word = word.lower()
    got = _youdao_dict(word)
    phon = None
    senses = []
    if got:
        phon = got[0]
        senses = got[1]
    if not phon:
        phon = _dictionaryapi_phonetic(word)
    if not phon and not senses:
        return None
    ph = None
    if phon:
        ph = f"/{phon.strip('/')}/"
    return {"phonetic": ph, "senses": senses}


# ---------------------------------------------------------------------------
# 内部实现
# ---------------------------------------------------------------------------
_POS_RE = re.compile(r"^([a-zA-Z]+\.\s*|【[^】]*】\s*|<[^>]+>\s*)")


# 把有道 trs 解析成去重的词义条目列表。
# trs (有道返回的 translations 字段) 每项是一条长串, 分号分隔多个子义项
# (如 week 的十来个"周"义), 且剥掉（…）用法括注后子义项会互相重复 —— 因此:
# 按分号拆条、去括注、组内去重、词性前缀顺延, 再跨义项组轮转取条目,
# 保证多词性单词各词性都有露出。
# 输入: trs — 有道 jsonapi 返回的 ec.word[0].trs 结构 (每项含 tr[].l.i 文本);
#       max_items — 最多返回的词条数 (默认 6)
# 输出: 词义字符串列表 (如 ["n. 周", "n. 星期", …]), 已去重、截断到 40 字符、
#       按词性前缀轮转; trs 为空/无有效内容时返回 []
def _sense_items(trs, max_items: int = 6):
    groups = []
    for t in trs or []:
        for tr in t.get("tr") or []:
            i = (tr.get("l") or {}).get("i")
            if isinstance(i, list):
                i = "".join(map(str, i))
            if not (isinstance(i, str) and i.strip()):
                continue
            m = _POS_RE.match(i.strip())
            pos = ""
            body = i.strip()
            if m:
                pos = m.group(1).strip()
                body = i.strip()[m.end():]
            items, seen = [], set()
            for part in re.split(r"[；;]", body):
                part = re.sub(r"[（(][^）)]*[)）]", "", part)
                part = re.sub(r"\s+", " ", part).strip(" ，,；;。")
                if not part:
                    continue
                key = part.lower()
                if key in seen:
                    continue
                seen.add(key)
                if len(part) > 40:
                    part = part[:40] + "…"
                entry = part
                if pos:
                    entry = f"{pos} {part}".strip()
                items.append(entry)
            if items:
                groups.append(items)
    out, seen, idx = [], set(), 0
    while len(out) < max_items:
        progressed = False
        for g in groups:
            if idx < len(g):
                progressed = True
                key = g[idx].lower()
                if key not in seen:
                    seen.add(key)
                    out.append(g[idx])
                    if len(out) >= max_items:
                        break
        if not progressed:
            break
        idx += 1
    return out


# 排版字符归一化, 用于查询与比对时消除字形差异。
# 输入: w — 任意单词/词条文本
# 输出: 归一化后的文本 — 弯引号 ’ ‘ → ', 各类连字符/破折号 ‐ ‑ ‒ – — → -
def _norm_word(w: str) -> str:
    for a, b in (("’", "'"), ("‘", "'"), ("‐", "-"), ("‑", "-"), ("‒", "-"), ("–", "-"), ("—", "-")):
        w = w.replace(a, b)
    return w


# 有道词典查询 (主源)。
# 输入: word — 待查英文单词 (内部先经 _norm_word 归一化)
# 输出: (音标, 词义列表) 二元组 — 音标取 usphone/ukphone (可能为 None),
#       词义列表由 _sense_items 解析 trs 得到; 请求失败或反爬校验不过
#       (返回词条与查询词不符) 时返回 None
# 注意必须用老端点 jsonapi —— 新端点 jsonapi_s 已反爬, 会随机返回无关词条。
def _youdao_dict(word: str):
    word = _norm_word(word)
    try:
        r = httpx.get("https://dict.youdao.com/jsonapi", params = {"dictno": "", "q": word}, timeout = 6.0)
        raw = (r.json().get("ec") or {}).get("word")
        w = {}
        if isinstance(raw, list) and raw:
            w = raw[0]
        elif isinstance(raw, dict):
            w = raw
        # 反爬漏网校验: 返回词条与查询词不符时整体作废 (两侧归一化后比对)
        rp = w.get("return-phrase")
        if isinstance(rp, dict):
            rp_val = rp.get("l", {}).get("i")
            if isinstance(rp_val, list):
                rp = "".join(map(str, rp_val))
            else:
                rp = rp_val
        if not rp or _norm_word(str(rp)).lower() != word.lower():
            return None
        ph = (w.get("usphone") or w.get("ukphone") or "").strip() or None
        return ph, _sense_items(w.get("trs"))
    except Exception:
        return None


# dictionaryapi.dev 兜底音标查询。
# 输入: word — 已转小写的待查单词 (URL 编码后请求)
# 输出: 第一个查到的音标字符串 (优先 entry.phonetic, 其次 phonetics[].text),
#       无音标或请求失败时返回 None
def _dictionaryapi_phonetic(word: str):
    try:
        r = httpx.get(f"https://api.dictionaryapi.dev/api/v2/entries/en/{quote(word)}", timeout = 6.0)
        if r.status_code != 200:
            return None
        for entry in r.json():
            ph = (entry.get("phonetic") or "").strip()
            if ph:
                return ph
            for p in entry.get("phonetics") or []:
                ph = (p.get("text") or "").strip()
                if ph:
                    return ph
    except Exception:
        return None
    return None
