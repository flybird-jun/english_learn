# -*- coding: utf-8 -*-
"""storage — SQLite 持久化: 单库单文件 (resource/practice.db) 收纳全部业务表

出题: 由研读台"学习完毕"按钮按篇触发 (路由后台线程调 design-exam skill),
storage 只负责存题与调度状态, 不主动触发出题。

表 (6 张):
  article_question  题目队列 (design-exam skill 直接写, article 存文件名不含扩展名);
                    used=0 表示未使用
  cards             article_question 的 1:1 扩展表 (cards.id = article_question.id);
                    card_json = py-fsrs Card.to_dict() 原样落盘, from_dict 无损往返
  review_logs       复习流水 (只追加); log_json = ReviewLog.to_dict() 原样落盘
  study_days        学习天数计数器 (单行, id=1): 每次复习后 O(1) 更新, stats 直接查,
                    免去对 review_logs 的全表扫描
  notes             笔记 (同文章同文本唯一, 前端按文本搜索定位)
  words_dict        单词词典缓存 (划词先查这里, 未命中才联网)

对外暴露线程安全的 Database (fetch/fetchval/fetch_row/exec/exec_many/txn)、is_empty()
与 now_str(); 实例由入口组装 (webapp.app.main), 经路由工厂闭包下发。
card_json.due / review_datetime 为 UTC ISO 微秒串, 等宽同格式可字典序比较
(json_extract 后比较仍成立); notes.created_at 等展示类时间为本地 naive now_str()。
"""
import sqlite3
import threading
from datetime import date, datetime, timedelta, timezone

from util.config import DB_PATH
from util.log import log


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


# 绑定参数归一: 多参平铺为首选写法 (db.exec(sql, a, b)), 兼容旧式单元组与命名参数 dict
def _params(args):
    if not args:
        return ()
    first = args[0]
    if len(args) == 1:
        if isinstance(first, (tuple, list, dict)):
            return first
        return (first,)
    return args


# 建表语句 (顺序敏感: cards 外键引用 article_question, 必须排在其后)
_tableSql = [
    """CREATE TABLE article_question (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        article  TEXT NOT NULL,
        question TEXT NOT NULL,
        answer   TEXT NOT NULL,
        used     INTEGER NOT NULL DEFAULT 0,
        UNIQUE(article, question)
    );""",
    # FSRS 调度状态: id 即 article_question.id (1:1)与card_json、log_json的card_id是相等的
    "CREATE TABLE cards (id INTEGER PRIMARY KEY REFERENCES article_question(id), card_json TEXT NOT NULL);",
    "CREATE TABLE review_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, log_json TEXT NOT NULL);",
    # 计数器 (恒单行, id=1): 由业务层更新, stats 直接查单行
    """CREATE TABLE study_days (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        last_date     TEXT NOT NULL,   -- 最近一次复习的本地日期 YYYY-MM-DD
        streak        INTEGER NOT NULL DEFAULT 1,  -- 当前连续学习天数
        total         INTEGER NOT NULL DEFAULT 1,  -- 累计学习天数 (按天去重)
        today_reviews INTEGER NOT NULL DEFAULT 1   -- 今日复习次数 (跨天归零重计)
    );""",
    """CREATE TABLE notes (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        article_id  TEXT NOT NULL,
        text        TEXT NOT NULL,
        note        TEXT NOT NULL DEFAULT '',
        translation TEXT,
        phonetic    TEXT,
        created_at  TEXT NOT NULL,
        UNIQUE(article_id, text)
    );""",
    """CREATE TABLE words_dict (
        word     TEXT PRIMARY KEY,   -- 小写归一化
        phonetic TEXT,
        senses   TEXT                -- 词义 JSON 串 (词性前缀+词义)
    );""",
]


class Database:
    def __init__(self, path: str = str(DB_PATH)):
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(path, check_same_thread = False)
        self.conn.row_factory = sqlite3.Row

        # foreign_keys 必须在无未提交事务时设置才生效 (PRAGMA 在事务内是 no-op),
        # 故紧跟 connect, 先于任何 DDL
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.execute("PRAGMA journal_mode=WAL")
        # 以最新的 study_days 表为标记判断是否全新库: 不存在 → is_init=True,
        self._is_init = self.fetchval("SELECT 1 FROM sqlite_master WHERE type='table' AND name='study_days'") is None
        if self._is_init:
            self.conn.executescript("\n".join(_tableSql))
            self.conn.commit()
        # 文章标识约定: article_question.article 一律存文件名 (不含扩展名)。
        # 旧数据存的是带扩展名的文件名, 启动时幂等迁一次 (LIKE 不匹配已是裸名的行)
        self.exec("UPDATE article_question SET article=substr(article,1,length(article)-3) WHERE article LIKE '%.md'")
        self.exec("UPDATE article_question SET article=substr(article,1,length(article)-4) WHERE article LIKE '%.txt'")

    # 列表查询: 返回行字典列表 (可能为空)。参数平铺: db.fetch(sql, a, b)。
    def fetch(self, sql, *params):
        with self.lock:
            rows = self.conn.execute(sql, _params(params)).fetchall()
            return [dict(row) for row in rows]

    # 单列单值查询: 返回首行首列 (空结果返回 None)。
    def fetchval(self, sql, *params):
        with self.lock:
            rows = self.conn.execute(sql, _params(params)).fetchall()
            if rows:
                return rows[0][0]
            return None

    # 单行查询: 返回首行字典 (空结果返回 None)。WHERE 主键/唯一键查询专用。
    def fetch_row(self, sql, *params):
        with self.lock:
            rows = self.conn.execute(sql, _params(params)).fetchall()
            if rows:
                return dict(rows[0])
            return None

    # 写入: 单条语句即写即提交。在 txn() 块内调用时挂在当前事务上不提交,
    # 由 txn 退出时统一 commit/rollback。判定须在 execute 之前 —— 本条 DML
    # 自身就会开启隐式事务, execute 之后 in_transaction 恒为 True。
    def exec(self, sql, *params):
        with self.lock:
            in_txn = self.conn.in_transaction
            cur = self.conn.execute(sql, _params(params))
            if not in_txn:
                self.conn.commit()
            return cur

    # 显式事务上下文: 多条语句一个 commit (如写 cards + 翻 used + 插 review_logs 必须原子)。
    # 不支持嵌套; 块内一律用 db 的接口 (exec/fetch/fetchval/exec_many), exec 不会中途提交。
    def txn(self):
        return _Txn(self)

    # 批量写入: 同 exec, executemany 语义 (同语句多组参数)。事务内不提交。
    def exec_many(self, sql, seq_params = ()):
        with self.lock:
            in_txn = self.conn.in_transaction
            cur = self.conn.executemany(sql, seq_params)
            if not in_txn:
                self.conn.commit()
            return cur

    def is_empty(self) -> bool:
        return self._is_init

    # -----------------------------------------------------------------------
    # 展示聚合 (全部只读, 首页/复习页展示数据统一从这里取)
    # -----------------------------------------------------------------------
    # 首页仪表盘全部展示数据, /api/stats 一次取齐。返回字典 (js 按需取用):
    #   question_count         题库总题数
    #   mastered_question      已掌握的题数 (回忆率≥90%)
    #   new_question_count     新题数 (未复习过的题)
    #   review_question_count  到期待复习的题数
    #   progress               掌握进度 (mastered_question/question_count 百分比, 0-100 整数)
    #   streak                 连续学习天数 (今天没学仍显示截至昨天的值; 停学多天为 0)
    #   today_reviews          今日复习次数 (跨天自动归零)
    #   review_counts          近 30 天按日复习次数 [{date: 'YYYY-MM-DD', count: n}],
    #                          缺失日补 0; 7 天视图由 js 取末尾 7 个元素
    #   pending_learn          待学习知识点 [{article, name, count}] (新题按文章聚合, 最多 4 篇)
    #   pending_review         待复习列表 [{article, name, count}] (到期题按文章聚合, 最多 4 篇)
    def home_page_stats(self) -> dict:
        # 题库总题数
        question_count = self.fetchval("SELECT COUNT(*) FROM article_question")

        # 已掌握的题数 (回忆率≥90%)
        mastered_question = self.fetchval("SELECT COUNT(*) FROM cards WHERE json_extract(card_json,'$.state')=2")

        # 新题数 (未复习过)
        new_question_count = self.fetchval("SELECT COUNT(*) FROM article_question WHERE used=0")

        now = datetime.now(timezone.utc).isoformat(timespec = "microseconds")
        # 需要复习的题数
        review_question_count = self.fetchval("SELECT COUNT(*) FROM cards WHERE json_extract(card_json,'$.due')<=?", now)

        # 连续天数: study_days 单行计数器, 这里只读
        row = self.fetch_row("SELECT last_date, streak, today_reviews FROM study_days WHERE id=1")
        today = date.today().isoformat()
        streak = 0
        if row:
            gap_ok = row["last_date"] in (today, (date.today() - timedelta(days = 1)).isoformat())
            if gap_ok:
                streak = row["streak"]

        # 近 30 天按日复习题数 (缺失日补 0);
        cutoff = (datetime.now(timezone.utc) - timedelta(days = 30)).isoformat(timespec = "microseconds")
        rows = self.fetch(
            "SELECT DATE(json_extract(log_json,'$.review_datetime'),'localtime') AS d, COUNT(*) AS n FROM review_logs"
            " WHERE json_extract(log_json,'$.review_datetime')>=? GROUP BY d", cutoff)
        agg = {r["d"]: r["n"] for r in rows}
        review_counts = [{"date": (date.today() - timedelta(days = i)).isoformat(),
                          "count": agg.get((date.today() - timedelta(days = i)).isoformat(), 0)}
                         for i in range(29, -1, -1)]

        # 待学习 / 待复习 按文章聚合, 各取前 4 篇 (article 已是不含扩展名的文件名)
        fmt = lambda rs: [{"article": r["article"], "name": r["article"], "count": r["n"]} for r in rs]
        learn = self.fetch("SELECT article, COUNT(*) AS n FROM article_question WHERE used=0 GROUP BY article ORDER BY n DESC LIMIT 4")
        review = self.fetch(
            "SELECT q.article, COUNT(*) AS n FROM cards c JOIN article_question q ON q.id=c.id"
            " WHERE json_extract(c.card_json,'$.due')<=? GROUP BY q.article ORDER BY n DESC LIMIT 4", now)

        progress = 0
        if question_count:
            progress = round(mastered_question / question_count * 100)
        today_reviews = 0
        if row and row["last_date"] == today:
            today_reviews = row["today_reviews"]
        return {
            "question_count": question_count,
            "mastered_question": mastered_question,
            "new_question_count": new_question_count,
            "review_question_count": review_question_count,
            "progress": progress,
            "streak": streak,
            "today_reviews": today_reviews,
            "review_counts": review_counts,
            "pending_learn": fmt(learn), "pending_review": fmt(review),
        }

    # 复习页数据:
    #   review_question_count  到期待复习的题数
    def review_page_stats(self) -> dict:
        # 到期待复习的题数
        review_question_count = self.fetchval(
            "SELECT COUNT(*) FROM cards WHERE json_extract(card_json,'$.due')<=?",
            datetime.now(timezone.utc).isoformat(timespec = "microseconds"))
        return {"review_question_count": review_question_count}

    
# ---------------------------------------------------------------------------
# 内部实现
# ---------------------------------------------------------------------------
class _Txn:
    def __init__(self, db: Database):
        self.db = db

    def __enter__(self):
        self.db.lock.acquire()
        # 不支持嵌套: RLock 可重入意味着嵌套不会卡锁, 只能靠事务状态显式拦截
        if self.db.conn.in_transaction:
            self.db.lock.release()
            raise RuntimeError("嵌套事务: 上一事务尚未提交/回滚")
        # 显式 BEGIN: 让事务边界与代码块边界重合, 块内 exec 靠 in_transaction
        # 识别"已在事务中"而不提交。IMMEDIATE 立取写锁, 避免写入时升级被拒。
        self.db.conn.execute("BEGIN IMMEDIATE")
        return self.db                     # conn 不出 storage, 块内用 db 的接口

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self.db.conn.commit()
            else:
                self.db.conn.rollback()
        finally:
            self.db.lock.release()
        return False
