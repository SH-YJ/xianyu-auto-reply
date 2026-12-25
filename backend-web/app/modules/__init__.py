"""业务功能模块（按领域分包）。

每个模块内部约定：
- router.py   对外 HTTP 路由
- service.py  业务逻辑
- schemas.py  本域 Pydantic 模型
- constants.py 域内常量/枚举

依赖方向：router -> service -> common.*，禁止 service 反向依赖 api 层。
"""