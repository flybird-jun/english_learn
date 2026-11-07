#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
main.py — 智学引擎 (AI 英语学习平台) 启动入口

用法:
  .venv/bin/python src/main.py [--host 127.0.0.1] [--port 7788] [--no-browser]
  依赖清单见 requirements.txt; 未安装时 Python 会直接抛 ImportError, 请先:
  pip install -r requirements.txt

启动流程: storage 初始化建表 → 启动 Web 服务。

模块结构 (src/, 均为无 __init__.py 的命名空间包):
  api/     外部交互 API: 文章解析分词 / 划词翻译与词典
  backend/ 业务后端: FSRS-6 调度 / SQLite 持久化
  util/    通用支撑: 配置常量 / 日志 / claude 无头出题与阅卷
  webapp/  Web 服务: FastAPI 路由 (按页面拆分) + 静态前端 static/
           (语音识别与朗读均由前端 Web Speech API 在浏览器侧完成)

页面: / 首页仪表盘 · /study 研读台 (划词翻译/笔记/朗读) · /review 复习考试 (FSRS)
"""
from webapp.app import main

if __name__ == "__main__":
    main()
