"""用户通知发送工具。

按用户已启用的通知渠道推送纯文本消息，供调度任务在需要人工介入时提醒用户。
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import select

from common.db.query_conditions import not_deleted
from common.db.session import async_session_maker
from common.models import NotificationChannel
from common.models.message_notification import MessageNotification
from common.models.xy_account import XYAccount
from common.utils.notification.notification_template import render_notification_template
from common.utils.notification.notification_utils import (
    parse_notification_config,
    send_bark_notification,
    send_dingtalk_notification,
    send_email_notification,
    send_feishu_notification,
    send_pushplus_notification,
    send_telegram_notification,
    send_webhook_notification,
    send_wechat_notification,
)


async def send_notification_to_owner(
    owner_id: int,
    message: str,
    template_type: str | None = None,
    template_context: dict | None = None,
    account_id: str | None = None,
) -> int:
    """向用户启用的通知渠道发送消息。

    指定 account_id 时只发送到该账号已订阅的渠道（与聊天消息通知一致），
    未指定时回退到用户全部启用的渠道。

    Args:
        owner_id: 用户ID
        message: 默认消息正文（渠道未配置模板时使用）
        template_type: 通知模板类型，对应渠道配置中的模板字段
        template_context: 模板占位符取值
        account_id: 闲鱼账号ID，用于按账号过滤通知渠道

    Returns:
        发送成功的渠道数量
    """
    async with async_session_maker() as session:
        if account_id:
            channels = (
                await session.execute(
                    select(NotificationChannel)
                    .join(
                        MessageNotification,
                        MessageNotification.channel_id == NotificationChannel.id,
                    )
                    .join(
                        XYAccount,
                        XYAccount.id == MessageNotification.account_pk,
                    )
                    .where(
                        MessageNotification.owner_id == owner_id,
                        XYAccount.owner_id == MessageNotification.owner_id,
                        XYAccount.account_id == account_id,
                        MessageNotification.account_identifier == account_id,
                        NotificationChannel.owner_id == owner_id,
                        not_deleted(MessageNotification),
                        not_deleted(NotificationChannel),
                        MessageNotification.enabled.is_(True),
                        NotificationChannel.enabled.is_(True),
                    )
                )
            ).scalars().all()
        else:
            channels = (
                await session.execute(
                    select(NotificationChannel).where(
                        NotificationChannel.owner_id == owner_id,
                        NotificationChannel.enabled.is_(True),
                    )
                )
            ).scalars().all()

    if not channels:
        if account_id:
            logger.info(
                f"[通知] 账号 {account_id} 未配置消息通知渠道，跳过发送"
            )
        else:
            logger.info(f"[通知] 用户 {owner_id} 未配置启用的通知渠道，跳过发送")
        return 0

    sent = 0
    for channel in channels:
        channel_type = (channel.channel_type or "").lower()
        try:
            config_data = parse_notification_config(channel.config_payload)
            channel_message = message
            if template_type and template_context is not None:
                channel_message = render_notification_template(
                    config_data, template_type, template_context, message
                )
            if channel_type in ("dingtalk", "ding_talk"):
                ok = await send_dingtalk_notification(config_data, channel_message)
            elif channel_type in ("feishu", "lark"):
                ok = await send_feishu_notification(config_data, channel_message)
            elif channel_type == "bark":
                ok = await send_bark_notification(config_data, channel_message)
            elif channel_type == "email":
                ok = await send_email_notification(config_data, channel_message, owner_id=owner_id)
            elif channel_type == "webhook":
                ok = await send_webhook_notification(config_data, channel_message)
            elif channel_type in ("wechat", "wechat_work"):
                ok = await send_wechat_notification(config_data, channel_message)
            elif channel_type == "telegram":
                ok = await send_telegram_notification(config_data, channel_message)
            elif channel_type == "pushplus":
                ok = await send_pushplus_notification(config_data, channel_message)
            else:
                logger.warning(f"[通知] 不支持的通知渠道类型: {channel_type} (channel_id={channel.id})")
                continue
            if ok:
                sent += 1
            else:
                logger.warning(f"[通知] 渠道发送失败: {channel_type} (channel_id={channel.id})")
        except Exception as exc:  # noqa: BLE001
            logger.error(f"[通知] 渠道发送异常: {channel_type} (channel_id={channel.id}): {exc}")

    return sent


__all__ = ["send_notification_to_owner"]
