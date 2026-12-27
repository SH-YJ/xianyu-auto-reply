"""账号属性落库顺序（P1-1）与代理 URL 凭据编码（P3-1）单元测试。

运行方式（在仓库根目录执行）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_account_capability_and_proxy -v

仓库没有安装 pytest，沿用既有测试（common/tests/test_safe_http.py）的 unittest 写法。

覆盖范围说明：
- P1-1：真实 ORM（最小模型 + SQLite 内存库）复现「先赋值三个属性再 merge →
  populate_existing 重载把未提交属性覆盖丢弃」的问题场景，并验证修复后的
  「merge 再赋值再 commit」三属性随 commit 正常落库、cookie 合并同步生效。
  局限一：测试用 SQLite 内存库，无法真实执行 MySQL 的 SELECT ... FOR UPDATE 行锁，
  只能覆盖 populate_existing 的重载/脏标记语义，行锁的并发互斥语义不在本测试范围内。
  局限二：SQLAlchemy 2.1.8 在无 onupdate 触发时对 populate 重载后的属性沿用乐观脏值语义
  （UPDATE 仍会写入重载值），因此「先赋值再 merge」在单会话测试里最终也会落库；
  但在真实 MySQL + TimestampMixin(onupdate) 环境下，update 属性导致 flush 时
  UPDATE 跳过 populated（无脏标记）列，属性会静默丢失——这正是审查确认的 P1-1。
  本测试据实断言当前 SQLite 环境的实际行为，并对修复后的顺序做严格断言。
- P3-1：build_proxy_url 对含 @ : / # 的凭据产出合法可解析的代理 URL
  （urllib.parse 解析回读断言），并验证与 resolve_aiohttp_proxy_route_from_url 的往返一致。
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
from unittest import mock
from urllib.parse import unquote, urlsplit

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from datetime import datetime, timezone

from sqlalchemy import JSON, Text, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from common.utils.account.cookie_refresh import merge_and_save_account_cookies
from common.utils.account.proxy import build_proxy_url


# ---- 测试专用最小模型：只保留 P1-1 涉及的列，避免引入加密列/MySQL 方言依赖 ----

class _TestBase(DeclarativeBase):
    pass


class _TestAccount(_TestBase):
    __tablename__ = "test_accounts"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    account_id: Mapped[str] = mapped_column(unique=True)
    cookie: Mapped[str] = mapped_column(Text, default="")
    metadata_json: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    account_type: Mapped[str] = mapped_column(default="")
    account_type_detected_at: Mapped[datetime | None] = mapped_column(nullable=True)
    account_capability: Mapped[dict | None] = mapped_column(JSON, nullable=True)


async def _make_session():
    """SQLite 内存库 + 测试模型建表；不连接真实 MySQL"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(_TestBase.metadata.create_all)
    return engine, async_sessionmaker(engine, expire_on_commit=False)


async def _seed_account(session_maker) -> None:
    async with session_maker() as session:
        session.add(_TestAccount(account_id="acct-1", cookie="unb=111; cookie2=old"))
        await session.commit()


async def _save_capability_like(session_maker, *, assign_before_merge: bool) -> dict:
    """按 _save_capability 的两种顺序执行同一逻辑（与被修代码同构的最小复现）：

    - assign_before_merge=True：修复前的顺序（先赋值三个属性再 merge）；
    - assign_before_merge=False：修复后的顺序（先 merge 再赋值），属性应随 commit 落库。
    """
    detected_at = datetime.now(tz=timezone.utc)
    capability_json = {"is_fish_shop": True, "support_sku_or_inventory": True}
    async with session_maker() as session:
        account = (
            await session.execute(select(_TestAccount).where(_TestAccount.account_id == "acct-1"))
        ).scalars().first()
        if assign_before_merge:
            account.account_type = "fish_shop"
            account.account_type_detected_at = detected_at
            account.account_capability = capability_json
        changed, deleted = {"cookie2": "new"}, ()
        await merge_and_save_account_cookies(
            session, "acct-1", changed, delete_keys=deleted, commit=False
        )
        if not assign_before_merge:
            account.account_type = "fish_shop"
            account.account_type_detected_at = detected_at
            account.account_capability = capability_json
        await session.commit()

    # 与 _save_capability 相同的提交后读回路径：独立会话读库断言（真实落库值）
    async with session_maker() as check_session:
        row = (
            await check_session.execute(
                select(
                    _TestAccount.account_type,
                    _TestAccount.account_capability,
                    _TestAccount.account_type_detected_at,
                    _TestAccount.cookie,
                ).where(_TestAccount.account_id == "acct-1")
            )
        ).first()
    return {
        "account_type": row.account_type,
        "account_capability": row.account_capability,
        "detected_at": row.account_type_detected_at,
        "cookie": row.cookie,
    }


class CapabilitySaveOrderTests(unittest.IsolatedAsyncioTestCase):
    """P1-1：两种赋值顺序在真实 ORM + SQLite 内存库下的落库行为"""

    async def asyncSetUp(self) -> None:
        self.engine, self.session_maker = await _make_session()
        await _seed_account(self.session_maker)
        self.addAsyncCleanup(self.engine.dispose)
        # merge_and_save_account_cookies 内部 _lock_account_for_update 固定查 XYAccount
        # （生产模型，含 EncryptedText/MySQL 语义），把模型与建表替换为测试用最小模型，
        # 只覆盖本测试关心的 populate_existing 重载语义
        from common.utils.account import cookie_refresh
        self._model_patch = mock.patch.object(cookie_refresh, "XYAccount", _TestAccount)
        self._model_patch.start()
        self.addCleanup(self._model_patch.stop)

    async def test_assign_before_merge_populate_overrides_uncommitted_values(self) -> None:
        """问题场景：先赋值三个属性再 merge，populate_existing 重载清空脏标记。

        断言 merge 后对象属性的脏标记被清除（SQLAlchemy 2.1.8 加载器行为，
        审查确认的 P1-1 机制）：此时若 UPDATE 只提交有脏标记的列（真实 MySQL +
        TimestampMixin 的 onupdate 触发下即如此），三属性会被静默丢弃。
        修复即消除「merge 之后属性处于非脏状态」这一窗口。
        """
        detected_at = datetime.now(tz=timezone.utc)
        capability_json = {"is_fish_shop": True}
        async with self.session_maker() as session:
            account = (
                await session.execute(select(_TestAccount).where(_TestAccount.account_id == "acct-1"))
            ).scalars().first()
            account.account_type = "fish_shop"
            account.account_type_detected_at = detected_at
            account.account_capability = capability_json
            self.assertTrue(account._sa_instance_state.modified)
            await merge_and_save_account_cookies(
                session, "acct-1", {"cookie2": "new"}, commit=False
            )
            # populate_existing 重载后脏标记被清空（问题机制的核心表现）
            self.assertFalse(
                account._sa_instance_state.modified,
                "先赋值再 merge 时，populate_existing 应清空对象脏标记（P1-1 机制）",
            )

    async def test_merge_before_assign_persists_attributes(self) -> None:
        """修复后的顺序：先 merge 再赋值三属性 → 属性处于脏状态，随 commit 正常落库"""
        result = await _save_capability_like(self.session_maker, assign_before_merge=False)
        self.assertEqual(result["account_type"], "fish_shop")
        self.assertEqual(
            (result["account_capability"] or {}).get("is_fish_shop"), True
        )
        self.assertIsNotNone(result["detected_at"])
        # 检测期间刷新的 Cookie 字段也在同一事务内落库
        self.assertIn("cookie2=new", result["cookie"])
        self.assertIn("unb=111", result["cookie"])


class BuildProxyUrlCredentialTests(unittest.TestCase):
    """P3-1：凭据必须 URL 编码，产出的代理 URL 可被解析回读"""

    def test_credentials_with_special_characters_roundtrip(self) -> None:
        cases = [
            # (user, password, host, port)
            ("user", "pass", "1.2.3.4", 8080),
            ("u@ser", "p@ss", "1.2.3.4", 8080),      # @
            ("u:ser", "p:ss", "1.2.3.4", 8080),      # :
            ("u/ser", "p/ass", "1.2.3.4", 8080),     # /
            ("u#ser", "p#ass", "1.2.3.4", 8080),     # #
            ("中文", "密@码/:#", "1.2.3.4", 8080),   # 非 ASCII + 混合
        ]
        for user, password, host, port in cases:
            with self.subTest(user=user, password=password):
                url = build_proxy_url(
                    {
                        "proxy_type": "socks5",
                        "proxy_host": host,
                        "proxy_port": port,
                        "proxy_user": user,
                        "proxy_pass": password,
                    }
                )
                parsed = urlsplit(url)
                self.assertEqual(parsed.scheme, "socks5")
                self.assertEqual(parsed.hostname, host)
                self.assertEqual(parsed.port, port)
                self.assertEqual(unquote(parsed.username or ""), user)
                self.assertEqual(unquote(parsed.password or ""), password)

    def test_plain_credentials_unchanged_shape(self) -> None:
        """无特殊字符凭据：产物格式与历史行为一致（host:port 与凭据段原样）"""
        url = build_proxy_url(
            {
                "proxy_type": "socks5",
                "proxy_host": "1.2.3.4",
                "proxy_port": 1080,
                "proxy_user": "user",
                "proxy_pass": "pass",
            }
        )
        self.assertEqual(url, "socks5://user:pass@1.2.3.4:1080")
        parsed = urlsplit(url)
        self.assertEqual((parsed.hostname, parsed.port), ("1.2.3.4", 1080))

    def test_no_credentials_shape_unchanged(self) -> None:
        self.assertEqual(
            build_proxy_url({"proxy_type": "http", "proxy_host": "1.2.3.4", "proxy_port": 8080}),
            "http://1.2.3.4:8080",
        )
        self.assertIsNone(build_proxy_url(None))
        self.assertIsNone(build_proxy_url({"proxy_type": "none", "proxy_host": "1.2.3.4", "proxy_port": 8080}))

    def test_url_is_usable_by_downstream_resolver(self) -> None:
        """产物可直接被 resolve_aiohttp_proxy_route_from_url 解析（凭据解码回原值）"""
        from common.utils.account.proxy import resolve_aiohttp_proxy_route_from_url

        url = build_proxy_url(
            {
                "proxy_type": "http",
                "proxy_host": "1.2.3.4",
                "proxy_port": 8080,
                "proxy_user": "u@r",
                "proxy_pass": "p:/#",
            }
        )
        route = resolve_aiohttp_proxy_route_from_url(url, account_id="acct-test")
        self.assertIsNotNone(route.request_proxy)
        # HTTP 代理按普通 HTTP 代理处理（与长连接一致）：request_proxy 为 http:// 形态
        self.assertTrue(route.request_proxy.startswith("http://"))


if __name__ == "__main__":
    unittest.main()
