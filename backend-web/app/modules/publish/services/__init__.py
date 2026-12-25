"""商品发布业务服务。

发布器与账号能力检测位于本包（``xianyu_publisher`` / ``xianyu_direct_publisher`` /
``xianyu_personal_publisher`` / ``publish_account_capability``）；
``common``/``promotion`` 通过硬编码路径动态加载，移动时需同步相关常量。
"""