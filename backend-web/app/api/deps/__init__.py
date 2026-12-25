"""FastAPI 依赖注入。

- ``auth``：数据库会话、用户认证与权限校验
- ``services``：各业务服务工厂
"""
from .auth import (
    get_current_active_user,
    get_current_user,
    get_db_session,
    require_permission,
    require_role,
)
from .services import (
    get_account_login_log_service,
    get_account_service,
    get_ai_reply_service,
    get_auth_service,
    get_blacklist_service,
    get_card_dock_service,
    get_card_service,
    get_db_backup_log_service,
    get_default_reply_service,
    get_email_log_service,
    get_item_service,
    get_keyword_service,
    get_message_notification_service,
    get_notification_channel_service,
    get_order_service,
    get_risk_log_service,
    get_system_setting_service,
    get_user_login_log_service,
    get_user_service,
)

__all__ = [
    "get_db_session",
    "get_current_user",
    "get_current_active_user",
    "require_permission",
    "require_role",
    "get_user_service",
    "get_account_service",
    "get_item_service",
    "get_order_service",
    "get_card_service",
    "get_default_reply_service",
    "get_keyword_service",
    "get_notification_channel_service",
    "get_system_setting_service",
    "get_risk_log_service",
    "get_account_login_log_service",
    "get_user_login_log_service",
    "get_email_log_service",
    "get_db_backup_log_service",
    "get_ai_reply_service",
    "get_auth_service",
    "get_message_notification_service",
    "get_blacklist_service",
    "get_card_dock_service",
]