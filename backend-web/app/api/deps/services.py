"""Service 依赖注入工厂。"""
from __future__ import annotations

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from .auth import get_db_session


# ==================== Service 依赖注入 ====================

async def get_user_service(session: AsyncSession = Depends(get_db_session)):
    """获取用户服务"""
    from app.modules.auth.services.user import UserService
    return UserService(session)


async def get_account_service(session: AsyncSession = Depends(get_db_session)):
    """获取账号服务"""
    from app.modules.accounts.services.account import AccountService
    return AccountService(session)


async def get_item_service(session: AsyncSession = Depends(get_db_session)):
    """获取商品服务"""
    from app.modules.items.services.item import ItemService
    return ItemService(session)


async def get_order_service(session: AsyncSession = Depends(get_db_session)):
    """获取订单服务"""
    from app.modules.orders.services.order import OrderService
    return OrderService(session)


async def get_card_service(session: AsyncSession = Depends(get_db_session)):
    """获取卡券服务"""
    from app.modules.cards.services.card import CardService
    return CardService(session)


async def get_default_reply_service(session: AsyncSession = Depends(get_db_session)):
    """获取默认回复服务"""
    from app.modules.chat.services.default_reply import DefaultReplyService
    return DefaultReplyService(session)


async def get_keyword_service(session: AsyncSession = Depends(get_db_session)):
    """获取关键词服务"""
    from app.modules.chat.services.keyword import KeywordService
    return KeywordService(session)


async def get_notification_channel_service(session: AsyncSession = Depends(get_db_session)):
    """获取通知渠道服务"""
    from app.modules.notifications.services.notification import NotificationChannelService
    return NotificationChannelService(session)


async def get_system_setting_service(session: AsyncSession = Depends(get_db_session)):
    """获取系统设置服务"""
    from app.modules.system.services.system_setting import SystemSettingService
    return SystemSettingService(session)



async def get_risk_log_service(session: AsyncSession = Depends(get_db_session)):
    """获取风控日志服务"""
    from app.modules.system.services.risk_control_log import RiskControlLogService
    return RiskControlLogService(session)


async def get_account_login_log_service(session: AsyncSession = Depends(get_db_session)):
    """获取账号登录日志服务"""
    from app.modules.accounts.services.account_login_log import AccountLoginLogService
    return AccountLoginLogService(session)


async def get_user_login_log_service(session: AsyncSession = Depends(get_db_session)):
    """获取用户登录日志服务"""
    from app.modules.auth.services.user_login_log import UserLoginLogService
    return UserLoginLogService(session)

async def get_email_log_service(session: AsyncSession = Depends(get_db_session)):
    """获取邮件日志服务"""
    from app.modules.notifications.services.email_log import EmailLogService
    return EmailLogService(session)


async def get_db_backup_log_service(session: AsyncSession = Depends(get_db_session)):
    """获取数据库备份日志服务"""
    from app.modules.system.services.db_backup_log import DbBackupLogService
    return DbBackupLogService(session)


async def get_ai_reply_service(session: AsyncSession = Depends(get_db_session)):
    """获取AI回复设置服务"""
    from app.modules.chat.services.ai_reply import AIReplySettingsService
    return AIReplySettingsService(session)


async def get_auth_service(session: AsyncSession = Depends(get_db_session)):
    """获取认证服务"""
    from app.modules.auth.services.auth import AuthService
    return AuthService(session)


async def get_message_notification_service(session: AsyncSession = Depends(get_db_session)):
    """获取消息通知服务"""
    from app.modules.notifications.services.notification import MessageNotificationService
    return MessageNotificationService(session)


async def get_blacklist_service(session: AsyncSession = Depends(get_db_session)):
    """获取黑名单服务"""
    from app.modules.chat.services.blacklist import BlacklistService
    return BlacklistService(session)


async def get_card_dock_service(session: AsyncSession = Depends(get_db_session)):
    """获取分销卡券对接服务"""
    from app.modules.cards.services.card_dock import CardDockService
    return CardDockService(session)
