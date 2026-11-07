# -*- coding: utf-8 -*-
"""fsrs — FSRS-6 复习调度服务 (类封装): 新卡池 → 组卷 → 评分调度 → 统计

  - 组装: 由入口构造 Database 后传入本类 (fsrs_service = FSRS(db)); 构造即读
    review_logs 决定权重并建 Scheduler;
  - 权重: 全新库 (db.is_empty()) 用官方默认 21 权重; 有复习数据则启动时用
    py-fsrs 内置 Optimizer 按 review_logs 训练 (失败回退默认); 步长/保持率内联字面量;
  - 卡片懒建: 新题以 article_question.used=0 为池, 首评判分后 apply_exam_question()
    在短事务内建卡 (cards.id = article_question.id) 并翻 used=1;
  - JSON 往返: cards.card_json = py-fsrs Card.to_dict() 原样, from_dict 还原,
    不手工映射任何字段; due 经 json_extract 字典序比较 (UTC ISO 微秒串);
  - 流水: review_logs.log_json = review_card() 返回的 ReviewLog.to_dict() 原样。
调用方: api/exam_api.py (组卷/判分后应用), 经 fsrs_service 调用。
展示聚合 (stats/trend/pending_lists) 在 storage.Database, 首页直接查 DB。
"""
import json
from datetime import date, datetime, timedelta, timezone

from fsrs import Card, Rating, Scheduler, ReviewLog
from fsrs.optimizer import Optimizer

from util.config import EXAM_MAX_CARDS
from util.log import log


class FSRS:
    # 构造 FSRS 服务 (进程拉起时执行一次, 无 UI 调用 —— main.py 导入 backend.fsrs
    # 时经模块尾部的 fsrs_service = FSRS(DB) 触发): 确定权重并建 Scheduler。
    # 权重来源: 全新库用官方默认 21 权重; 有复习数据则按 review_logs 训练 (失败回退)。
    def __init__(self, db):
        self._db = db
        # 官方 FSRS-6 默认 21 权重 (py-fsrs 6.3.2 / ts-fsrs v5.4.2 / fsrs-rs v6.6.2 一致)
        weights = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
                   0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
                   1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]

        empty = db.is_empty()
        if not empty:
            try:
                weights = self._get_optimizer_para()
                log("FSRS 权重已由 review_logs 训练:", [round(x, 4) for x in weights])
            except Exception as e:
                log("FSRS 权重训练失败, 回退官方默认权重:", repr(e))

        self._sceduler = Scheduler(parameters = weights,
                                   desired_retention = 0.9,
                                   learning_steps = (timedelta(minutes = 1), timedelta(minutes = 10)),
                                   relearning_steps = (timedelta(minutes = 10),),
                                   maximum_interval = 36500,
                                   enable_fuzzing = False)

    # 训练 21 权重: 全量 review_logs → py-fsrs Optimizer (张量已逐项转 float)。
    # 仅构造时调用一次 (有复习数据才走), 无 UI 调用。
    def _get_optimizer_para(self) -> list:
        rows = self._db.fetch("SELECT log_json FROM review_logs")
        logs = [ReviewLog.from_dict(json.loads(r["log_json"])) for r in rows]
        optimizer = Optimizer(logs)
        return optimizer.compute_optimal_parameters()   # 源码已把张量逐项转 float

    # -----------------------------------------------------------------------
    # 组卷 / 调度
    # -----------------------------------------------------------------------
    # 评分调度统一入口 (老题/新题同一函数): 事务内查卡 —— 已有卡原地 UPDATE 调度,
    # 无卡则首评建卡 (cards.id = article_question.id) 并翻 used=1; 流水一律追加,
    # study_days 计数器同步推进。
    # 幂等: 并发/重试窗口内卡已存在则退化为普通调度, 不重复建卡。
    # 调用链: exam_api.finish_exam (复习页收卷 POST /api/exam/finish 触发) →
    # 调度结果落库, 经 cards 表随 finish 响应在复习页逐题详情展示。
    def apply_exam_question(self, question_id: int, rating: int) -> None:
        if rating not in (1, 2, 3, 4):
            raise ValueError("rating 必须为 1-4")
        now = datetime.now(timezone.utc)
        with self._db.txn() as db:               # RLock 全程持有: 读改写原子
            card_json = db.fetchval("SELECT card_json FROM cards WHERE id=?", question_id)
            card = Card(card_id = question_id)
            if card_json:
                card = Card.from_dict(json.loads(card_json))
            new_card, new_card_log = self._sceduler.review_card(card, Rating(rating), now)
            if card_json:                        # 老卡: 原地调度
                db.exec("UPDATE cards SET card_json=? WHERE id=?", json.dumps(new_card.to_dict(), ensure_ascii = False), question_id)
            else:                                # 新题首评: 建卡 + 翻 used=1
                # id 用题目 id 而非 py-fsrs 随机 epoch 值: log_json.card_id 才能关联到卡
                db.exec("INSERT INTO cards(id, card_json) VALUES (?,?)", question_id, json.dumps(new_card.to_dict(), ensure_ascii = False))
                db.exec("UPDATE article_question SET used = 1 WHERE id = ?", question_id)
            db.exec("INSERT INTO review_logs(log_json) VALUES (?)", json.dumps(new_card_log.to_dict(), ensure_ascii = False))
            self._touch_study_days(db)

    # 组卷: 先从新题 (article_question used=0) 按 id 升序取, 不足 limit
    # (默认/上限 20) 再从已复习到期的题 (due<=now, 按 due 升序) 补足。
    # 返回 [{id, question}] — id 即 article_question.id; 答案不下发 (阅卷时回库取)。
    # 调用链: exam_api.start_exam → POST /api/review/session →
    # 复习页"开始考试"按钮 (review.js)。
    def get_exam_question(self, limit: int | None = None) -> list:
        limit = max(1, min(limit or EXAM_MAX_CARDS, EXAM_MAX_CARDS))
        fresh = self._db.fetch("SELECT id, question FROM article_question WHERE used=0 ORDER BY id LIMIT ?", limit)
        items = [{"id": r["id"], "question": r["question"]} for r in fresh]
        n_fill = limit - len(items)
        if n_fill > 0:
            now = datetime.now(timezone.utc).isoformat(timespec = "microseconds")
            due = self._db.fetch(
                "SELECT q.id, q.question FROM cards c JOIN article_question q ON q.id=c.id"
                " WHERE json_extract(c.card_json,'$.due')<=? ORDER BY json_extract(c.card_json,'$.due') LIMIT ?", now, n_fill)
            items += [{"id": r["id"], "question": r["question"]} for r in due]
        return items

    # -----------------------------------------------------------------------
    # 内部实现
    # -----------------------------------------------------------------------
    # 更新 study_days 计数器 (调用方需持有 self._db.txn()): 同日 +1 次, 连续日
    # streak +1, 断档重置 1; 连锁影响首页的 streak/today_reviews 展示。
    # 仅内部调用: 由 apply_exam_question 在每次调度落库时执行。
    def _touch_study_days(self, db):
        today = date.today().isoformat()
        yest = (date.today() - timedelta(days = 1)).isoformat()
        row = db.fetch_row("SELECT last_date, streak, total FROM study_days WHERE id=1")
        if row is None:                       # 首次复习: 建行, 连续/累计均从 1 起
            db.exec("INSERT INTO study_days(id, last_date, streak, total, today_reviews) VALUES (1, ?, 1, 1, 1)", today)
        elif row["last_date"] == today:       # 同日再复习: 只有今日次数 +1
            db.exec("UPDATE study_days SET today_reviews = today_reviews + 1 WHERE id=1")
        else:                                 # 跨天: 昨天学过则连续 +1, 否则重置为 1
            streak = row["streak"] + 1
            if row["last_date"] != yest:
                streak = 1
            db.exec("UPDATE study_days SET last_date=?, streak=?, total=total+1, today_reviews=1 WHERE id=1", today, streak)
