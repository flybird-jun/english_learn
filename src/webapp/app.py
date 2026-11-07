# -*- coding: utf-8 -*-
"""app — Web 服务装配与启动入口: FastAPI 实例 + 安全中间件 + 页面壳 + uvicorn

  - 页面: / 首页仪表盘 · /study 研读台 · /review 复习考试 (静态前端在 static/, 数据走 /api/*);
  - API 路由按页面拆分, 经路由工厂闭包下发业务对象 —— 全部业务对象 (storage/fsrs/
    exam_service) 在 main() 中构造, 无模块级全局单例;
  - Host 校验中间件: 仅回环监听时阻断 DNS rebinding;
  - main(): 目录初始化 / 业务对象组装 / 自动开浏览器 / uvicorn.run。
    语音识别与朗读均由前端 Web Speech API 在浏览器侧完成, 服务端无音频链路。
"""
import argparse
import threading
import webbrowser

import uvicorn
from fastapi import FastAPI
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from api.exam_api import ExamService
from backend.fsrs import FSRS
from backend.storage import Database
from util.config import ARTICLE_DIR, DB_PATH, PICTURE_DIR, WEB_DIR
from webapp import routes_home, routes_review, routes_study

app = FastAPI(title = "English Practice")
SERVER_LOOPBACK = {"host": "127.0.0.1"}     # main() 按 --host 更新; 非回环监听时关闭 Host 校验


class NoCacheStaticFiles(StaticFiles):
    """静态资源禁强缓存: 前端改动即时生效, 避免浏览器拿旧 JS 排查幽灵问题。"""
    def file_response(self, *args, **kwargs):
        resp = super().file_response(*args, **kwargs)
        resp.headers["Cache-Control"] = "no-cache"
        return resp


@app.middleware("http")
async def _host_guard(request, call_next):
    """仅本机回环监听时校验 Host 头, 阻断 DNS rebinding 类攻击。"""
    if SERVER_LOOPBACK["host"]:
        host = (request.headers.get("host") or "").strip()
        if host.startswith("["):            # [::1]:7788 形式
            host = host.split("]", 1)[0].lstrip("[")
        else:                               # 127.0.0.1:7788 / localhost / 裸 ::1
            host = host.split(":", 1)[0] or host
        if host not in ("127.0.0.1", "localhost", "::1"):
            return JSONResponse({"detail": "拒绝非本机 Host 请求"}, status_code = 403)
    return await call_next(request)


# ---------------------------------------------------------------------------
# 页面壳 ( / 首页 · /study 研读台 · /review 复习考试 ), 数据接口在各 routes_*
# ---------------------------------------------------------------------------
# HTML 壳必须禁缓存: 前端改动频繁, 浏览器拿旧 HTML 会配新接口产生"幽灵问题"
NO_CACHE = {"Cache-Control": "no-cache"}


@app.get("/", response_class = HTMLResponse)
def index():
    return FileResponse(str(WEB_DIR / "index.html"), headers = NO_CACHE)


@app.get("/study", response_class = HTMLResponse)
def study_page():
    return FileResponse(str(WEB_DIR / "study.html"), headers = NO_CACHE)


@app.get("/review", response_class = HTMLResponse)
def review_page():
    return FileResponse(str(WEB_DIR / "review.html"), headers = NO_CACHE)


app.mount("/static", NoCacheStaticFiles(directory = str(WEB_DIR)), name = "static")
app.mount("/picture", NoCacheStaticFiles(directory = str(PICTURE_DIR)), name = "picture")


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description = "英语研读台 — 划词翻译 · 笔记 · 浏览器朗读")
    ap.add_argument("--host", default = "127.0.0.1", help = "监听地址 (默认 127.0.0.1)")
    ap.add_argument("--port", type = int, default = 7788, help = "端口 (默认 7788)")
    ap.add_argument("--no-browser", action = "store_true", help = "启动后不自动打开浏览器")
    args = ap.parse_args()

    SERVER_LOOPBACK["host"] = args.host
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        SERVER_LOOPBACK["host"] = ""

    ARTICLE_DIR.mkdir(parents = True, exist_ok = True)

    # 业务对象组装 (唯一构造点): 出题由研读台"学习完毕"按钮按篇触发, 启动即就绪
    db = Database()
    fsrs_service = FSRS(db)
    exam_service = ExamService(db, fsrs_service)
    app.include_router(routes_home.create_home_router(db))
    app.include_router(routes_review.create_review_router(exam_service))
    app.include_router(routes_study.create_study_router(db))

    url = f"http://{args.host}:{args.port}"
    print("=" * 62)
    print("  ⚡ 智学引擎 · AI 英语学习平台")
    print(f"  地址: {url}")
    print(f"  文章目录: {ARTICLE_DIR}")
    print(f"  数据库:   {DB_PATH}")
    print("=" * 62)

    if not args.no_browser:
        threading.Timer(1.5, _open_browser, (url,)).start()

    uvicorn.run(app, host = args.host, port = args.port, log_level = "warning")


def _open_browser(url):
    try:
        webbrowser.open(url)
    except Exception:
        print(f"请手动打开: {url}")
