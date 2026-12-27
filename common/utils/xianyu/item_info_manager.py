"""
商品信息管理模块

提供商品信息的获取、保存等功能（不依赖 WebSocket）
"""
import asyncio
import json
import re
import time
from typing import Optional, Dict, Any, List

from loguru import logger

from common.utils.account.cookie_refresh import (
    apply_cookie_updates_to_account,
    extract_cookies_from_response,
)
from common.utils.account.proxy import AiohttpProxyRoute, get_account_proxy_route
from common.utils.text.text_utils import safe_str

# 兼容「46人想要」「1万人想要」「1.2万人想要」「1万+人想要」等格式
_WANT_COUNT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(万?)\s*\+?\s*人想要")
# 平台可能把想要数改为结构化数值字段返回（键名不区分大小写）
_WANT_COUNT_NUM_KEYS = {"wantcnt", "wantnum", "wantcount", "wantpersonnum"}


def _want_from_number_node(value: Any) -> int:
    """把结构化想要数节点转为 int，非法内容返回 0。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return max(0, int(value))
    if isinstance(value, str):
        # 支持「1.2万」「1万+」等文本数值
        match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(万?)\s*\+?", value.strip())
        if match:
            number = float(match.group(1))
            if match.group(2) == "万":
                number *= 10000
            return int(number)
    return 0


def extract_want_count(label_data: Any) -> int:
    """从商品数据（itemLabelDataVO / 整个商品卡片）解析想要人数。

    平台返回形式会随版本变化：文本标签「N人想要」（含「万」单位）、
    或结构化数值字段（wantCnt / wantNum 等）。这里先查数值字段，
    再递归遍历所有字符串兜底匹配；解析不到时返回 0，不抛异常。
    """
    if not label_data:
        return 0
    stack: List[Any] = [label_data]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if str(key).lower() in _WANT_COUNT_NUM_KEYS:
                    number = _want_from_number_node(value)
                    if number > 0:
                        return number
            stack.extend(node.values())
        elif isinstance(node, (list, tuple)):
            stack.extend(node)
        elif isinstance(node, str):
            match = _WANT_COUNT_RE.search(node)
            if match:
                try:
                    number = float(match.group(1))
                except (TypeError, ValueError):
                    return 0
                if match.group(2) == "万":
                    number *= 10000
                return int(number)
    return 0


class ItemInfoManager:
    """商品信息管理器
    
    管理商品信息的获取、保存等操作（纯 HTTP API 调用，不需要 WebSocket）
    """
    
    def __init__(self, cookie_id: str, cookies_str: str, session=None):
        """初始化商品信息管理器
        
        Args:
            cookie_id: 账号ID
            cookies_str: Cookie字符串
            session: aiohttp session（可选）
        """
        self.cookie_id = cookie_id
        self.cookies_str = cookies_str
        self.cookies = self._parse_cookies(cookies_str)
        self.session = session
        self._own_session = False
        # 账号代理路由：自建会话时按账号代理配置解析；外部传入会话时保持直连
        self._proxy_route = AiohttpProxyRoute()
    
    def _parse_cookies(self, cookies_str: str) -> dict:
        """解析Cookie字符串为字典"""
        from common.utils.xianyu.xianyu_utils import trans_cookies
        return trans_cookies(cookies_str)
    
    def _safe_str(self, e) -> str:
        """安全地将异常转换为字符串（委托公共实现）"""
        return safe_str(e)
    
    def update_cookies(self, cookies_str: str):
        """更新Cookie"""
        self.cookies_str = cookies_str
        self.cookies = self._parse_cookies(cookies_str)
    
    async def _ensure_session(self):
        """确保session已创建
        
        参照旧框架backend/app/services/xianyu/xianyu_async.py的create_session方法
        """
        if not self.session:
            import aiohttp
            # 账号配置了代理时走代理，与长连接保持同一出口 IP
            self._proxy_route = await get_account_proxy_route(self.cookie_id)
            headers = {
                'accept': 'application/json',
                'accept-encoding': 'gzip, deflate, br',  # 排除zstd，aiohttp不支持
                'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'cache-control': 'no-cache',
                'content-type': 'application/x-www-form-urlencoded',
                'origin': 'https://www.goofish.com',
                'pragma': 'no-cache',
                'referer': 'https://www.goofish.com/',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'cookie': self.cookies_str
            }
            connector = self._proxy_route.connector or aiohttp.TCPConnector(limit=100, limit_per_host=30)
            self.session = aiohttp.ClientSession(
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=30),
                connector=connector
            )
            self._own_session = True
    
    async def close(self):
        """关闭session"""
        if self._own_session and self.session:
            await self.session.close()
            self.session = None
            self._own_session = False

    async def get_item_list_info(self, page_number=1, page_size=20, retry_count=0, 
                                  update_config_cookies_callback=None, myid=None,
                                  group_name="在售"):
        """获取商品列表信息，自动处理token失效的情况

        Args:
            page_number (int): 页码，从1开始
            page_size (int): 每页数量，默认20
            group_name (str): 商品分组，个人版仅支持「在售」「已售出」；
                「已下架」不在列表接口开放，需用单商品编辑详情查询。
            retry_count (int): 重试次数，内部使用
            update_config_cookies_callback: 更新Cookie的回调函数
            myid: 用户ID

        Returns:
            dict: 包含商品列表的字典
        """
        from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
        
        if retry_count >= 4:
            logger.error("获取商品信息失败，重试次数过多")
            return {"success": False, "error": "获取商品信息失败，重试次数过多"}

        # 确保session已创建
        await self._ensure_session()

        params = {
            'jsv': '2.7.2',
            'appKey': '34839810',
            't': str(int(time.time()) * 1000),
            'sign': '',
            'v': '1.0',
            'type': 'originaljson',
            'accountSite': 'xianyu',
            'dataType': 'json',
            'timeout': '20000',
            'api': 'mtop.idle.web.xyh.item.list',
            'sessionOption': 'AutoLoginOnly',
            'spm_cnt': 'a21ybx.im.0.0',
            'spm_pre': 'a21ybx.collection.menu.1.272b5141NafCNK'
        }

        data = {
            'needGroupInfo': False,
            'pageNumber': page_number,
            'pageSize': page_size,
            'groupName': group_name,
            'defaultGroup': True,
            "userId": myid or self.cookie_id
        }
        # 只有「在售」分组带固定 groupId；传其它 groupId 会被平台忽略并回落到在售
        if group_name == '在售':
            data['groupId'] = '58877261'

        # 从cookies中获取token
        token = trans_cookies(self.cookies_str).get('_m_h5_tk', '').split('_')[0] if trans_cookies(self.cookies_str).get('_m_h5_tk') else ''

        # 生成签名
        data_val = json.dumps(data, separators=(',', ':'))
        sign = generate_sign(params['t'], token, data_val)
        params['sign'] = sign

        try:
            headers = {
                'Cookie': self.cookies_str,
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://www.goofish.com/',
                'Origin': 'https://www.goofish.com'
            }
            
            # 打印请求参数和请求头（Cookie 是接管账号的凭证，日志脱敏只记长度）
            logger.info(f"【{self.cookie_id}】请求参数 params: {params}")
            logger.info(f"【{self.cookie_id}】请求数据 data: {data}")
            logger.info(f"【{self.cookie_id}】请求数据 data_val: {data_val}")
            safe_headers = dict(headers)
            if safe_headers.get('Cookie'):
                safe_headers['Cookie'] = f'<已脱敏，长度{len(safe_headers["Cookie"])}>'
            logger.info(f"【{self.cookie_id}】请求头 headers: {safe_headers}")
            
            async with self.session.post(
                'https://h5api.m.goofish.com/h5/mtop.idle.web.xyh.item.list/1.0/',
                params=params,
                proxy=self._proxy_route.request_proxy,
                data={'data': data_val},
                headers=headers
            ) as response:
                res_json = await response.json()

                # 检查并更新Cookie
                if 'set-cookie' in response.headers:
                    new_cookies = extract_cookies_from_response(response)

                    if new_cookies:
                        # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并以合并结果同步内存 Cookie
                        self.cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                            self.cookie_id, self.cookies_str, new_cookies
                        )
                        self.cookies = self._parse_cookies(self.cookies_str)
                        if update_config_cookies_callback:
                            await update_config_cookies_callback()

                # 检查响应是否成功
                if res_json.get('ret') and res_json['ret'][0] == 'SUCCESS::调用成功':
                    items_data = res_json.get('data', {})
                    card_list = items_data.get('cardList', [])

                    # 解析cardList中的商品信息
                    items_list = []
                    for card in card_list:
                        card_data = card.get('cardData', {})
                        if card_data:
                            item_label_data = card_data.get('itemLabelDataVO', {})
                            # 想要数优先取标签数据；平台若把该字段移出 itemLabelDataVO，
                            # 回退扫描整张卡片
                            want_count = extract_want_count(item_label_data)
                            if not want_count:
                                want_count = extract_want_count(card_data)
                            item_info = {
                                'id': card_data.get('id', ''),
                                'title': card_data.get('title', ''),
                                'price': card_data.get('priceInfo', {}).get('price', ''),
                                'price_text': card_data.get('priceInfo', {}).get('preText', '') + card_data.get('priceInfo', {}).get('price', ''),
                                'category_id': card_data.get('categoryId', ''),
                                'auction_type': card_data.get('auctionType', ''),
                                'item_status': card_data.get('itemStatus', 0),
                                'item_status_desc': '已售出' if str(card_data.get('itemStatus')) == '1' else '',
                                'detail_url': card_data.get('detailUrl', ''),
                                'pic_info': card_data.get('picInfo', {}),
                                'detail_params': card_data.get('detailParams', {}),
                                'track_params': card_data.get('trackParams', {}),
                                'item_label_data': item_label_data,
                                'want_count': want_count,
                                'card_type': card.get('cardType', 0)
                            }
                            items_list.append(item_info)

                    logger.info(f"成功获取到 {len(items_list)} 个商品")

                    return {
                        "success": True,
                        "page_number": page_number,
                        "page_size": page_size,
                        "current_count": len(items_list),
                        "items": items_list,
                        "raw_data": items_data
                    }
                else:
                    error_msg = res_json.get('ret', [''])[0] if res_json.get('ret') else ''
                    if 'FAIL_SYS_TOKEN_EXOIRED' in error_msg or 'token' in error_msg.lower():
                        logger.warning(f"Token失效，准备重试: {error_msg}")
                        await asyncio.sleep(0.5)
                        return await self.get_item_list_info(page_number, page_size, retry_count + 1, update_config_cookies_callback, myid, group_name)
                    else:
                        logger.error(f"获取商品信息失败: {res_json}")
                        return {"success": False, "error": f"获取商品信息失败: {error_msg}"}

        except Exception as e:
            logger.error(f"商品信息API请求异常: {self._safe_str(e)}")
            await asyncio.sleep(0.5)
            return await self.get_item_list_info(page_number, page_size, retry_count + 1, update_config_cookies_callback, myid, group_name)

    async def get_all_items(self, page_size=20, max_pages=None, update_config_cookies_callback=None, myid=None):
        """获取所有商品信息（自动分页）

        Args:
            page_size (int): 每页数量，默认20
            max_pages (int): 最大页数限制，None表示无限制
            update_config_cookies_callback: 更新Cookie的回调函数
            myid: 用户ID

        Returns:
            dict: 包含所有商品信息的字典
        """
        all_items = []
        page_number = 1

        logger.info(f"开始获取所有商品信息，每页{page_size}条")

        while True:
            if max_pages and page_number > max_pages:
                logger.info(f"达到最大页数限制 {max_pages}，停止获取")
                break

            logger.info(f"正在获取第 {page_number} 页...")
            result = await self.get_item_list_info(page_number, page_size, 0, update_config_cookies_callback, myid)

            if not result.get("success"):
                logger.error(f"获取第 {page_number} 页失败: {result}")
                break

            current_items = result.get("items", [])
            if not current_items:
                logger.info(f"第 {page_number} 页没有数据，获取完成")
                break

            all_items.extend(current_items)

            logger.info(f"第 {page_number} 页获取到 {len(current_items)} 个商品")

            if len(current_items) < page_size:
                logger.info(f"第 {page_number} 页商品数量少于页面大小，获取完成")
                break

            page_number += 1
            await asyncio.sleep(1)

        logger.info(f"所有商品获取完成，共 {len(all_items)} 个商品")

        return {
            "success": True,
            "total_pages": page_number,
            "total_count": len(all_items),
            "items": all_items
        }


