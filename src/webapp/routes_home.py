# -*- coding: utf-8 -*-
"""routes_home — 首页仪表盘路由: 学习进度 / 趋势 / 待办列表

展示聚合 (stats/trend/pending_lists) 统一在 storage.Database。
路由工厂: create_home_router(db) 由 webapp.app.main 组装, db 经闭包下发。
"""
from fastapi import APIRouter


def create_home_router(db):
    router = APIRouter()

    @router.get("/api/stats")
    def api_stats():
        # 首页仪表盘: 全部展示数据一次返回 (含义见 storage.Database.home_page_stats 注释)
        return db.home_page_stats()

    return router
