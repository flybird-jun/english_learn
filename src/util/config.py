# -*- coding: utf-8 -*-
"""config — 全局配置: 目录路径与业务常量

所有资源路径以仓库根 (PROJECT_DIR) 为锚点:
  resource/article/      英语文章 (design-exam 出题源)
  resource/practice.db   SQLite 主库 (翻译缓存/笔记/FSRS/考试, 表结构见 backend/storage.py)
语音识别与朗读由前端 Web Speech API 在浏览器侧完成, 服务端无音频/模型链路。
其余常量: 各接口文本上限 / claude 调用超时 / FSRS 默认保持率。
"""
from pathlib import Path

# 本文件位于 src/util/, 向上两级到仓库根 (resource/ 所在目录)
PROJECT_DIR = Path(__file__).resolve().parents[2]
RESOURCE_DIR = PROJECT_DIR / "resource"
ARTICLE_DIR = RESOURCE_DIR / "article"
DB_PATH = RESOURCE_DIR / "practice.db"
PICTURE_DIR = RESOURCE_DIR / "picture"     # 界面装饰图 (背景/大脑/头像等, /picture 挂载)

# 前端静态页: src/webapp/static/
WEB_DIR = Path(__file__).resolve().parents[1] / "webapp" / "static"

NOTES_MAX_LIMIT = 1000         # /api/notes limit 夹取上限

EXAM_MAX_CARDS = 20            # 单场考试题量上限
DESIGN_TIMEOUT = 2400          # design-exam (claude 出题) 超时: 新文章多+模型自开校验耗时长
GRADING_TIMEOUT = 600          # judge-answer (claude 统一阅卷) 超时: 整场题一次判完
