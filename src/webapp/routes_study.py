# -*- coding: utf-8 -*-
"""routes_study — 研读台路由: 文章 · 划词翻译/词典 · 笔记 · 学习完毕出题

  /api/articles /api/article/{file_name}            文章列表与原文 (服务端只读原文本
                                              原样返回, 段落切分/markdown 清洗/显示全由前端负责)
  /api/dict                                   单词词典 (words_dict 持久缓存, 划词先查库;
                                              划句翻译在前端 JS 直调外部源, 不走服务端)
  /api/notes (GET/POST/DELETE)                笔记 CRUD (同文章同文本 upsert, 前端按文本搜索定位)
  /api/article/{file_name}/finish (POST)      学习完毕: 后台线程对该文章调 design-exam 出题
  /api/article/{file_name}/design-status (GET) 出题状态查询 (running=在途, designed=题库已有题)

朗读 (单词/划句/全文) 与音色列表由前端 speechSynthesis 在浏览器侧完成, 不走服务端。
文章标识一律用文件名 (不含扩展名), article_question.article 同此约定; 只支持 .md。
路由工厂: create_study_router(db) 由 webapp.app.main 组装, db 经闭包下发。
"""
import json
import re
import threading

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from api.translate_api import translate_word
from util.config import ARTICLE_DIR, NOTES_MAX_LIMIT
from backend.storage import now_str
from util.claude_cli import design_exam
from util.log import log


class NoteReq(BaseModel):
    article_id: str
    text: str
    note: str = ""
    translation: str = ""
    phonetic: str = ""


def create_study_router(db):
    router = APIRouter()
    # 出题在途注册表 (闭包内, 无全局单例): 同篇文章防重复触发
    _design_lock = threading.Lock()
    _design_running = set()

    # -----------------------------------------------------------------------
    # 文章
    # -----------------------------------------------------------------------
    @router.get("/api/articles")
    def api_articles():
        return [{"file_name": p.stem} for p in sorted(ARTICLE_DIR.glob("*.md"))]

    @router.get("/api/article/{file_name}")
    def api_article(file_name: str):
        """文章原文: 服务端只读文件内容原样返回, 不做段落切分与 markdown 清洗,
        前端拿到 text 后自行切段/清洗/渲染。"""
        p = ARTICLE_DIR / (file_name + ".md")
        if not p.is_file():
            raise HTTPException(404, "文章不存在")
        return {"file_name": file_name, "text": p.read_text(encoding = "utf-8", errors = "replace")}

    # -----------------------------------------------------------------------
    # 笔记
    # -----------------------------------------------------------------------
    @router.get("/api/dict")
    def api_dict(text: str):
        """单词词典: 音标 + 多条词义。持久缓存于 words_dict 表; 查不到返回空值, 前端优雅降级。"""
        word = text.strip()
        has_space = re.search(r"\s", word)
        if has_space or not word or len(word) > 40:
            return {"phonetic": None, "senses": []}
        key = word.lower()
        row = db.fetch_row("SELECT phonetic, senses FROM words_dict WHERE word=?", key)
        if row:
            return {"phonetic": row["phonetic"], "senses": json.loads(row["senses"] or "[]")}
        d = translate_word(key)
        if d:
            # 词义为空可能是源站瞬时故障(仅兜底音标成功), 缓存会让空结果永久化, 只回不存
            if d["senses"]:
                db.exec("INSERT OR REPLACE INTO words_dict(word, phonetic, senses) VALUES (?,?,?)", key, d["phonetic"], json.dumps(d["senses"], ensure_ascii = False))
            return d
        return {"phonetic": None, "senses": []}

    @router.get("/api/notes")
    def api_list_notes(limit: int = 300):
        limit = max(1, min(limit, NOTES_MAX_LIMIT))     # 防负数/超大值
        return db.fetch("SELECT * FROM notes ORDER BY created_at DESC, id DESC LIMIT ?", limit)

    @router.post("/api/notes")
    def api_add_note(req: NoteReq):
        """加入笔记: 同文章同文本视为同一条, 已存在则用非空字段覆盖 (可先存原文后补翻译)。"""
        text = re.sub(r"\s+", " ", req.text).strip()
        note = req.note.strip()
        trans = re.sub(r"\s+", " ", req.translation).strip()
        phon = req.phonetic.strip()
        # 只要求原文: 翻译未返回时也可先收进笔记, 之后同词再 ＋ 经 upsert 补全
        if not text:
            raise HTTPException(400, "文本为空")
        row = db.fetch_row("SELECT id, note, translation, phonetic FROM notes WHERE article_id=? AND text=?", req.article_id, text)
        if row:                         # 已在笔记: 只用非空字段覆盖
            db.exec("UPDATE notes SET note=?, translation=?, phonetic=? WHERE id=?",
                    note or row["note"], trans or row["translation"], phon or row["phonetic"], row["id"])
            return {"id": row["id"]}
        try:
            cur = db.exec("INSERT INTO notes(article_id, text, note, translation, phonetic, created_at) VALUES (?,?,?,?,?,?)",
                          req.article_id, text, note, trans, phon, now_str())
            return {"id": cur.lastrowid}
        except Exception:               # 并发同文本撞 UNIQUE: 退化为更新
            row = db.fetch_row("SELECT id FROM notes WHERE article_id=? AND text=?", req.article_id, text)
            if row is None:
                raise HTTPException(500, "笔记写入失败")
            db.exec("UPDATE notes SET note=?, translation=?, phonetic=? WHERE id=?", note, trans, phon, row["id"])
            return {"id": row["id"]}

    @router.delete("/api/notes/{rid}")
    def api_del_note(rid: int):
        db.exec("DELETE FROM notes WHERE id=?", rid)
        return {"ok": True}

    # -----------------------------------------------------------------------
    # 学习完毕出题
    # -----------------------------------------------------------------------
    @router.post("/api/article/{file_name}/finish")
    def api_article_finish(file_name: str):
        """学习完毕: 后台线程对该文章调 design-exam 出题 (可耗时数分钟), 立即返回。
        同一篇文章只允许学习完毕一次: 题库已有该文章的题 (designed) 即拒绝重复
        触发; "出题中" (running) 期间重复点击直接返回 running, 幂等。"""
        if not (ARTICLE_DIR / (file_name + ".md")).is_file():
            raise HTTPException(404, "文章不存在")
        with _design_lock:
            if file_name in _design_running:
                return {"ok": True, "state": "running"}
            # 题库已有该文章的题 = 已学习完毕, 不可再次"学习完毕"
            if db.fetchval("SELECT 1 FROM article_question WHERE article=? LIMIT 1", file_name) is not None:
                raise HTTPException(409, "该文章已学习完毕, 不可重复出题")
            _design_running.add(file_name)

        def work():
            try:
                design_exam(file_name)
                log(f"design-exam 出题完成: {file_name}")
            except Exception as e:
                log(f"design-exam 出题失败: {file_name}", repr(e))
            finally:
                with _design_lock:
                    _design_running.discard(file_name)

        threading.Thread(target = work, daemon = True).start()
        return {"ok": True, "state": "started"}

    @router.get("/api/article/{file_name}/design-status")
    def api_design_status(file_name: str):
        """出题状态: running=后台出题中; designed=题库已有该文章的题目
        (article_question.article 存文件名, 不含扩展名, 与 file_name 直接相等)。"""
        with _design_lock:
            running = file_name in _design_running
        designed = db.fetchval("SELECT 1 FROM article_question WHERE article=? LIMIT 1", file_name) is not None
        return {"running": running, "designed": designed}

    return router
