# -*- coding: utf-8 -*-
"""routes_review — 复习考试路由 (两个接口): 组卷 · 收卷同步阅卷

  POST /api/review/session   组卷: fsrs.get_exam_question 取题, 题面下发 (答案不下发)
  POST /api/exam/finish      收卷: 前端传回 {id, reply, rating} 全量, 服务端
                             claude judge-answer 判分 + apply_exam_question 计入 FSRS,
                             完整结果随响应返回 (请求耗时分钟级)

无会话状态: 题目/作答/评分由前端持有, 服务重启对作答无影响。
出题不走 HTTP —— 启动时 storage 初始化检查未出题文章自动调 design-exam。
路由工厂: create_review_router(exam_service) 由 webapp.app.main 组装。
"""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from util.config import EXAM_MAX_CARDS


class Submission(BaseModel):
    id: int                     # article_question.id
    reply: str | None = None    # 语音识别文本; None = 跳过 (判分按空回复处理)
    rating: int | None = None   # 现场评分 1-4; 判对按此档计入 (缺省 Good), 判错强制 Again


class FinishReq(BaseModel):
    items: list[Submission]


def create_review_router(exam_service):
    router = APIRouter()

    @router.post("/api/review/session")
    def api_review_session(limit: int = EXAM_MAX_CARDS):
        # 组卷 (纯查询; 题目不带答案)
        s = exam_service.start_exam(limit)
        if not s["total"]:
            raise HTTPException(400, "没有到期的题目, 稍后再复习或先用 design-exam 分析新文章")
        return s

    @router.post("/api/exam/finish")
    def api_exam_finish(req: FinishReq):
        # 收卷并同步阅卷: 判分 + FSRS 计入完成后返回 {id: correct} (阻塞分钟级)
        return exam_service.finish_exam([it.model_dump() for it in req.items])

    return router
