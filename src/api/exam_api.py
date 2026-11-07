# -*- coding: utf-8 -*-
"""exam_api — 复习考试后台: 组卷 → 同步阅卷 + FSRS 计入 (全无状态)

HTTP 路由在 webapp/routes_review.py, 本模块承载判分工作 (api/exam_api.py)。
考试零会话状态: 题目/作答/评分由前端持有, 服务端只按题目 id 回库取数 ——
语音识别在浏览器侧完成 (Web Speech API), 前端收卷时把 {id, reply, rating}
全量传回, 服务端同步判分并当场应用 FSRS, 判分结果 [{id, correct}] 随响应返回;
服务重启对作答无影响。
  - 组卷: start_exam() 纯查询 (fsrs.get_exam_question), 题面下发、答案永不过前端
    (阅卷时按 id 回库取);
  - 阅卷: finish_exam() 同步完成 —— 作答的题建一张临时表, 一次 claude judge-answer
    判完; 判对→用户所选档 (缺省 Good); 判错 / 未作答 → 统一 Again (人人有调度);
    新题此刻首评建卡, 老卡原地调度。
出题 (design-exam) 不走本模块 —— 直接用 Claude Code 跑 design-exam skill 落库。
"""
from util import claude_cli


class ExamService:
    """阅卷编排: 持有所注入的 storage 与 fsrs 服务, 无任何会话状态。"""

    def __init__(self, db, fsrs_service):
        self._db = db
        self._fsrs = fsrs_service

    # -----------------------------------------------------------------------
    # 组卷 / 同步阅卷 (全无状态: 题目/作答/评分由前端持有, 服务端按题目 id 回库)
    # -----------------------------------------------------------------------
    def start_exam(self, limit: int | None = None) -> dict:
        questions = self._fsrs.get_exam_question(limit)
        return {"total": len(questions), "questions": questions}

    def finish_exam(self, exam_replies: list) -> dict:
        # 回库取题目与答案 (前端只带 id, 答案永不过前端)
        for exam_reply in exam_replies:
            answer = self._db.fetch_row("SELECT question, answer FROM article_question WHERE id=?", exam_reply["id"])
            assert answer is not None, f"题库中没有题目 id={exam_reply['id']}"

            exam_reply["answer"] = answer["answer"]
            exam_reply["question"] = answer["question"]
        grades = self._grade(exam_replies)
        for exam_reply in exam_replies:
            rating = exam_reply['rating']
            if not grades[exam_reply['id']]:
                rating = 1                      # 未作答 / 判错: 统一 Again
            assert rating in (1, 2, 3, 4), f"评分档位异常: id={exam_reply['id']} rating={rating} (前端作答后必选档)"
            self._fsrs.apply_exam_question(exam_reply['id'], rating)
        return grades

    # 全量阅卷: 全部行 (含未作答, reply 为 NULL) 建一张临时表 → claude judge-answer
    # 一次判完回写 → 读回。返回 {id: correct}; 空回复会被判错, 调度时统一计入 Again。
    def _grade(self, graded_rows: list) -> dict:
        db = self._db
        table = "grading"
        db.exec(f"DROP TABLE IF EXISTS {table}")
        db.exec(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, question TEXT, answer TEXT, reply TEXT, correct BOOLEAN)")
        # 正确/错误只能写 0/1 (见 judge-answer skill); 不设 DEFAULT —— 未判分的行保持
        # NULL, 这样"回写数量 == 题数"才可检测 (设了默认值漏判会被 0 静默顶替)
        with db.txn():
            db.exec_many(f"INSERT INTO {table} (id, question, answer, reply) VALUES (?,?,?,?)",
                         [(r["id"], r["question"], r["answer"], r["reply"]) for r in graded_rows])
        try:
            claude_cli.grade_table(table)
            graded = {r["id"]: r["correct"] for r in db.fetch(f"SELECT id, correct FROM {table}")}
            judged = {i: c for i, c in graded.items() if c is not None}
            assert len(judged) == len(graded_rows), \
                f"判分数量不符: 应判 {len(graded_rows)} 题, LLM 仅完成 {len(judged)} 题 (漏判或 correct 写了非法值)"
        finally:
            try:
                db.exec(f"DROP TABLE IF EXISTS {table}")
            except Exception:
                pass
        return graded
