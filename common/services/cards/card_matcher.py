"""
统一卡券匹配服务

功能：
1. 提供统一的卡券查询方法（通过关联表查询，含向后兼容回退）
2. 提供统一的规格匹配逻辑（完全匹配 > 名称匹配 > 通用卡券）
3. 提供批量查询商品卡券配置状态
4. 被 backend-web、websocket、scheduler 三个服务统一调用

匹配优先级：
- 完全匹配：spec_name + spec_value 都匹配
- 名称匹配：仅 spec_name 匹配（暂未启用，保留扩展）
- 通用卡券：is_multi_spec=False 的卡券
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from loguru import logger
from sqlalchemy import bindparam, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.card import Card
from common.models.card_item_relation import CardItemRelation
from common.models.xy_catalog_item import XYCatalogItem


from common.utils.temporal.time_utils import safe_isoformat

def card_spec_group(
    is_multi_spec: Optional[bool],
    spec_name: Optional[str],
    spec_value: Optional[str],
) -> tuple:
    """卡券的规格分组键（不含来源）

    多规格卡券按 spec_name + spec_value 区分；通用卡券共用一个分组。
    与发货侧规格匹配口径一致：有订单规格信息时只有多规格卡券命中，
    无规格信息时只有通用卡券命中，所以两者互不冲突。
    """
    if is_multi_spec:
        return ("spec", (spec_name or "").strip().lower(), (spec_value or "").strip().lower())
    return ("general",)


class CardMatcher:
    """统一卡券匹配器"""

    def __init__(self, session: AsyncSession):
        """
        初始化卡券匹配器
        
        Args:
            session: 异步数据库会话
        """
        self.session = session

    async def _validate_catalog_items_for_owner(
        self,
        item_ids: List[str],
        effective_user_id: int,
    ) -> None:
        """校验商品归属：目录内商品必须属于该用户；目录外的孤儿 item_id 仅当已有
        该用户的历史关联记录时放行，避免破坏历史数据保存，同时禁止绑定他人/未知商品。

        Raises:
            ValueError: 存在归属他人或既不在目录也无历史关联的商品
        """
        clean_item_ids = list({i for i in (item_ids or []) if i})
        if not clean_item_ids:
            return
        item_owner_rows = (await self.session.execute(
            select(XYCatalogItem.item_id, XYCatalogItem.owner_id).where(
                XYCatalogItem.item_id.in_(clean_item_ids)
            )
        )).all()
        if any(row[1] != effective_user_id for row in item_owner_rows):
            raise ValueError("商品不存在或无权操作")
        catalog_item_ids = {row[0] for row in item_owner_rows}
        missing_ids = [iid for iid in clean_item_ids if iid not in catalog_item_ids]
        if missing_ids:
            legacy_rows = (await self.session.execute(
                select(CardItemRelation.item_id).where(
                    CardItemRelation.item_id.in_(missing_ids),
                    CardItemRelation.user_id == effective_user_id,
                )
            )).all()
            legacy_ids = {row[0] for row in legacy_rows}
            if any(iid not in legacy_ids for iid in missing_ids):
                raise ValueError("商品不存在或无权操作")

    async def get_cards_by_item_id(
        self,
        item_id: str,
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        根据商品ID获取匹配的卡券列表（统一入口）
        
        查询顺序：
        1. 从 xy_card_item_relations 关联表查询（含 source/dock_record_id）
        2. 对查询结果进行规格匹配过滤
        
        注意：同一个 card_id 可能有多条关联记录（不同 source），每条都会单独返回。
        
        Args:
            item_id: 商品ID
            spec_name: 规格名称（可选，用于多规格匹配）
            spec_value: 规格值（可选，用于多规格匹配）
            
        Returns:
            匹配的卡券字典列表（每条含 card_source 和 dock_record_id）
        """
        # 1. 优先从关联表查询（返回 Card+source+dock_record_id 元组，不去重）
        relation_rows = await self._query_cards_with_source(item_id)
        
        # 关联表是唯一事实来源；无关联记录即视为该商品未配置卡券
        if not relation_rows:
            logger.info(f"卡券匹配: item_id={item_id}, 未找到任何卡券")
            return []

        # 每行转为字典，附带 source 信息
        all_cards = []
        for card, card_source, dock_record_id in relation_rows:
            card_dict = self._card_to_dict(card)
            card_dict["card_source"] = card_source or "own"
            card_dict["dock_record_id"] = dock_record_id
            all_cards.append(card_dict)

        # 规格匹配过滤（对字典列表过滤）
        matched = self._match_card_dicts_by_spec(all_cards, spec_name, spec_value)
        # 按 card.id 去重（发货场景下同一张卡券视为一张）：
        # 关联表可能因历史数据冗余或对接关系存在多条同 card_id 记录
        matched = self._dedup_cards_by_id(matched)
        logger.info(
            f"卡券匹配: item_id={item_id}, 来源=关联表, "
            f"查询到={len(all_cards)}条, 规格过滤/去重后={len(matched)}张, "
            f"spec_name={spec_name}, spec_value={spec_value}"
        )
        return matched

    @staticmethod
    def _dedup_cards_by_id(cards: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """按 card.id 去重，优先保留 card_source='own' 的记录
        
        场景：同一张卡券可能因历史数据冗余或对接关系在关联表有多条记录，
        发货/匹配场景下应视为同一张卡券，避免误报"多卡冲突"。
        
        Args:
            cards: 卡券字典列表
            
        Returns:
            去重后的卡券字典列表（保持原顺序，但 own 源优先）
        """
        # 第一轮：收集每个 card_id 的最优记录（own 优先，否则首个）
        best_by_id: Dict[Any, Dict[str, Any]] = {}
        order: List[Any] = []
        for c in cards:
            cid = c.get("id")
            if cid is None:
                continue
            source = c.get("card_source") or "own"
            if cid not in best_by_id:
                best_by_id[cid] = c
                order.append(cid)
            elif source == "own" and best_by_id[cid].get("card_source") != "own":
                # 遇到 own 源，替换之前的非 own 记录
                best_by_id[cid] = c
        return [best_by_id[cid] for cid in order]

    async def get_all_cards_by_item_id(
        self,
        item_id: str,
        user_id: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """
        获取商品关联的所有卡券（管理展示用，不过滤启用状态和规格）
        
        与 get_cards_by_item_id 不同，此方法：
        1. 不过滤 Card.enabled，返回启用和禁用的卡券
        2. 不做规格匹配，返回所有规格的卡券
        3. 返回关联表中的 source 和 dock_record_id
        
        Args:
            item_id: 商品ID
            user_id: 用户ID；非 None 时校验商品归属并只返回该用户的卡券
            
        Returns:
            所有关联的卡券字典列表（含 card_source, dock_record_id）
        """
        conditions = [CardItemRelation.item_id == item_id]
        if user_id is not None:
            # 商品属于其他用户时直接拒绝，避免探测他人商品配置
            owner_rows = (await self.session.execute(
                select(XYCatalogItem.owner_id).where(XYCatalogItem.item_id == item_id)
            )).all()
            if any(row[0] != user_id for row in owner_rows):
                return []

        # 1. 优先从关联表查询（不过滤 enabled），同时取出 source 和 dock_record_id
        stmt = (
            select(Card, CardItemRelation.source, CardItemRelation.dock_record_id)
            .join(
                CardItemRelation,
                Card.id == CardItemRelation.card_id,
            )
            .where(*conditions)
        )
        result = await self.session.execute(stmt)
        rows = result.all()

        # 关联表是唯一事实来源；无关联记录即视为该商品未关联卡券
        if not rows:
            return []

        if user_id is not None:
            # 自有卡券按 Card.user_id 归属过滤；对接卡券的 Card 属于供应商，
            # 需要当前用户持有对应的合法 DockRecord（id、card_id、level 均匹配）才保留。
            dock_candidates: Dict[int, tuple] = {}
            candidate_card_ids: set = set()
            for row in rows:
                card = row[0]
                source = row[1] or "own"
                dock_record_id = row[2]
                if card.user_id == user_id:
                    continue
                if source in ("dock_l1", "dock_l2") and dock_record_id:
                    dock_candidates[dock_record_id] = (card.id, source)
                    candidate_card_ids.add(card.id)

            valid_dock_pairs: set = set()
            if dock_candidates:
                from common.models.dock_record import DockRecord
                dock_rows = (await self.session.execute(
                    select(DockRecord.id, DockRecord.card_id, DockRecord.level).where(
                        DockRecord.user_id == user_id,
                        DockRecord.id.in_(list(dock_candidates.keys())),
                        DockRecord.card_id.in_(list(candidate_card_ids)),
                        DockRecord.status == True,  # noqa: E712
                        DockRecord.owner_disabled == False,  # noqa: E712
                    )
                )).all()
                for dock_id, dock_card_id, dock_level in dock_rows:
                    candidate = dock_candidates.get(dock_id)
                    if not candidate:
                        continue
                    expected_level = 1 if candidate[1] == "dock_l1" else 2
                    if dock_card_id == candidate[0] and dock_level == expected_level:
                        valid_dock_pairs.add((dock_id, dock_card_id))

            rows = [
                row for row in rows
                if row[0].user_id == user_id
                or (
                    (row[1] or "own") in ("dock_l1", "dock_l2")
                    and row[2] is not None
                    and (row[2], row[0].id) in valid_dock_pairs
                )
            ]
            if not rows:
                return []

        cards_out = []
        for row in rows:
            card_dict = self._card_to_dict(row[0])
            card_dict["card_source"] = row[1] or "own"
            card_dict["dock_record_id"] = row[2]
            cards_out.append(card_dict)
        return cards_out

    async def get_card_item_ids(
        self,
        card_id: int,
        user_id: Optional[int] = None,
    ) -> List[str]:
        """
        获取卡券关联的所有商品ID列表
        
        Args:
            card_id: 卡券ID
            user_id: 用户ID；非 None 时要求卡券属于该用户
            
        Returns:
            商品ID列表
        """
        if user_id is not None:
            owned = (await self.session.execute(
                select(Card.id).where(Card.id == card_id, Card.user_id == user_id)
            )).first()
            if not owned:
                return []
        stmt = select(CardItemRelation.item_id).where(
            CardItemRelation.card_id == card_id
        )
        result = await self.session.execute(stmt)
        return [row[0] for row in result.all()]

    async def get_items_with_card_status(
        self,
        item_ids: List[str],
    ) -> Dict[str, bool]:
        """
        批量查询商品是否配置了卡券（不区分用户，与发货配置弹窗查询逻辑一致）
        
        Args:
            item_ids: 商品ID列表
            
        Returns:
            {item_id: True/False} 字典
        """
        if not item_ids:
            return {}
        
        # 关联表是唯一事实来源
        configured_items: set = set()
        try:
            stmt = select(CardItemRelation.item_id).where(
                CardItemRelation.item_id.in_(item_ids),
            ).distinct()
            result = await self.session.execute(stmt)
            configured_items = {row[0] for row in result.all()}
        except Exception as e:
            logger.warning(f"从关联表查询卡券状态失败: {e}")

        logger.info(f"卡券状态查询: 查询商品数={len(item_ids)}, 命中={len(configured_items)}")
        return {item_id: item_id in configured_items for item_id in item_ids}

    async def _get_item_multi_spec_flag(self, item_id: str) -> bool:
        """判断商品是否为多规格商品（读 xy_catalog_items.metadata.is_multi_spec）"""
        if not item_id:
            return False
        rows = (await self.session.execute(
            select(XYCatalogItem.metadata_json).where(XYCatalogItem.item_id == item_id).limit(5)
        )).all()
        for row in rows:
            md = row[0] or {}
            if isinstance(md, dict) and md.get('is_multi_spec'):
                return True
        return False

    async def _validate_item_multi_spec_compatibility(
        self,
        item_ids: List[str],
        card_ids: List[int],
    ) -> None:
        """先判断商品是否多规格：单规格商品只允许绑定通用卡券（非多规格卡）

        原因：发货规格匹配规则是「订单带规格信息只命中多规格卡，不带规格只命中通用卡」，
        单规格商品的订单不带规格信息，绑上多规格卡后永远不可能被命中（死配置），
        因此在保存关联时直接拦下并给出可读提示。

        Raises:
            ValueError: 目标商品为单规格但所选卡券含多规格卡券
        """
        clean_item_ids = list({i for i in (item_ids or []) if i})
        clean_card_ids = list({c for c in (card_ids or []) if c})
        if not clean_item_ids or not clean_card_ids:
            return

        spec_cards = (await self.session.execute(
            select(Card.id, Card.name).where(
                Card.id.in_(clean_card_ids),
                Card.is_multi_spec == True,  # noqa: E712
            )
        )).all()
        if not spec_cards:
            return

        # 查出目标商品中属于单规格的那些
        meta_rows = (await self.session.execute(
            select(XYCatalogItem.item_id, XYCatalogItem.title, XYCatalogItem.metadata_json).where(
                XYCatalogItem.item_id.in_(clean_item_ids)
            )
        )).all()
        multi_ids = set()
        title_map = {}
        for iid, title, md in meta_rows:
            if title and iid not in title_map:
                title_map[iid] = title
            if isinstance(md, dict) and md.get('is_multi_spec'):
                multi_ids.add(iid)
        # 已在商品表但明确非多规格（或查不到记录，保守按非多规格拦，避免死配置）
        non_multi_items = [iid for iid in clean_item_ids if iid not in multi_ids]
        if not non_multi_items:
            return

        sample_item = non_multi_items[0]
        item_label = title_map.get(sample_item) or sample_item
        card_labels = "、".join(f"「{n}」" for _, n in spec_cards[:3])
        more = f" 等 {len(spec_cards)} 张" if len(spec_cards) > 3 else ""
        if len(non_multi_items) > 1:
            raise ValueError(
                f"商品「{item_label}」等 {len(non_multi_items)} 个单规格商品不能绑定多规格卡券 {card_labels}{more}："
                f"单规格商品的订单不带规格信息，多规格卡券永远无法匹配发货。"
                f"请改用通用卡券，或只给多规格商品绑定多规格卡券"
            )
        raise ValueError(
            f"商品「{item_label}」是单规格商品，不能绑定多规格卡券 {card_labels}{more}："
            f"单规格商品的订单不带规格信息，多规格卡券永远无法匹配发货。"
            f"请改用通用卡券"
        )

    async def _validate_card_items_unique(
        self,
        card: Card,
        item_ids: List[str],
    ) -> None:
        """校验把卡券 card 绑定到 item_ids 后，不会和商品上已有的卡券「同来源同规格」撞车

        卡券侧写入的关联系 source 为空（发货侧按自有 own 处理），因此只需与商品上
        已有的自有来源卡券比较；规则与商品侧弹窗完全一致：同一商品、同一来源、
        同一规格只能有一张卡券，否则发货侧会整组跳过导致不发货。

        Raises:
            ValueError: 存在冲突商品，message 为可直接展示给用户的提示
        """
        target_ids = [i for i in item_ids if i]
        if not target_ids:
            return

        stmt = (
            select(
                CardItemRelation.item_id,
                Card.name,
                Card.is_multi_spec,
                Card.spec_name,
                Card.spec_value,
            )
            .join(Card, Card.id == CardItemRelation.card_id)
            .where(
                CardItemRelation.item_id.in_(target_ids),
                CardItemRelation.card_id != card.id,
                or_(CardItemRelation.source.is_(None), CardItemRelation.source == "own"),
            )
        )
        rows = (await self.session.execute(stmt)).all()

        target_group = card_spec_group(card.is_multi_spec, card.spec_name, card.spec_value)
        conflicts: Dict[str, str] = {}
        for item_id, name, is_multi_spec, spec_name, spec_value in rows:
            if card_spec_group(is_multi_spec, spec_name, spec_value) != target_group:
                continue
            conflicts.setdefault(item_id, name)
        if not conflicts:
            return

        # 补商品标题，便于直接看出是哪几个商品冲突
        titles: Dict[str, str] = {}
        title_rows = (await self.session.execute(
            select(XYCatalogItem.item_id, XYCatalogItem.title).where(
                XYCatalogItem.item_id.in_(list(conflicts))
            )
        )).all()
        for item_id, title in title_rows:
            if title and item_id not in titles:
                titles[item_id] = title

        parts = [
            f"「{titles.get(item_id) or item_id}」已绑定「{card_name}」"
            for item_id, card_name in conflicts.items()
        ]
        preview = "；".join(parts[:3])
        more = f"，另有 {len(parts) - 3} 个商品" if len(parts) > 3 else ""
        raise ValueError(
            f"以下商品已有同来源同规格的卡券：{preview}{more}。"
            f"同一商品同一来源同一规格只能配置一张卡券（发货需唯一匹配），"
            f"请先在商品侧取消原卡券，或改用不同规格的卡券"
        )

    async def update_card_item_relations(
        self,
        card_id: int,
        user_id: Optional[int],
        item_ids: List[str],
    ) -> Dict[str, int]:
        """
        更新卡券的商品关联关系（先删旧关联再插新关联，同一事务）
        
        Args:
            card_id: 卡券ID
            user_id: 用户ID；None 表示管理员作用域（按卡券真实归属写入）
            item_ids: 新的商品ID列表
            
        Returns:
            {"added": 新增数量, "removed": 删除数量}
        """
        if user_id is None:
            card = (await self.session.execute(
                select(Card).where(Card.id == card_id)
            )).scalars().first()
            if not card:
                raise ValueError("卡券不存在或无权操作")
            effective_user_id = card.user_id
        else:
            card = (await self.session.execute(
                select(Card).where(Card.id == card_id, Card.user_id == user_id)
            )).scalars().first()
            if not card:
                raise ValueError("卡券不存在或无权操作")
            effective_user_id = user_id

        # 目标商品必须存在于目录且属于目标用户（或目录外孤儿商品已有该用户历史关联）
        # 先做归属校验，避免对他人商品在后续校验中返回商品已有卡券名称等信息。
        await self._validate_catalog_items_for_owner(item_ids, effective_user_id)

        # 先校验同来源同规格唯一（发货只认唯一匹配），校验不过直接拒绝，避免删旧关联后才报错
        await self._validate_card_items_unique(card, item_ids)
        # 先判断目标商品是否多规格：单规格商品不能绑定多规格卡券
        await self._validate_item_multi_spec_compatibility(item_ids, [card_id])

        # 删除旧关联（限定归属目标用户，避免影响其他用户在该卡券下的关联记录）
        delete_result = await self.session.execute(
            text("DELETE FROM xy_card_item_relations WHERE card_id = :card_id AND user_id = :user_id"),
            {"card_id": card_id, "user_id": effective_user_id}
        )
        removed = delete_result.rowcount
        
        # 插入新关联（executemany 一次往返；added 语义与原实现一致：计非空 item_id 数）
        params = [
            {"user_id": effective_user_id, "card_id": card_id, "item_id": item_id}
            for item_id in item_ids
            if item_id
        ]
        if params:
            await self.session.execute(
                text("""
                    INSERT IGNORE INTO xy_card_item_relations
                    (user_id, card_id, item_id, dock_record_id, created_at, updated_at)
                    VALUES (:user_id, :card_id, :item_id, 0, NOW(), NOW())
                """),
                params,
            )
        added = len(params)

        await self.session.flush()
        return {"added": added, "removed": removed}

    async def _validate_unique_card_per_source(
        self,
        card_relations: Optional[List[Dict[str, Any]]],
    ) -> None:
        """校验同一商品「同来源 + 同规格」只配置一张卡券

        发货侧按来源(own→dock_l1→dock_l2)分组后要求分组内「有且仅有一张」才命中
        （见 auto_delivery_handler 的按优先级选卡、agree_pickup_delivery.pick_unique_own_card），
        同来源出现多张会被整组跳过，导致该商品自动发货静默失效，因此在保存时直接拦下。

        分组口径：
        - 多规格卡券按 spec_name+spec_value 区分（一个商品不同规格各一张是正常用法）
        - 非多规格卡券同为「通用」组，同来源只能一张
        - 通用卡券与多规格卡券不会同时命中同一订单，互不冲突

        Raises:
            ValueError: 存在同来源同规格的多张卡券，message 为可直接展示给用户的提示
        """
        given_ids = [rel.get("card_id") for rel in (card_relations or []) if rel.get("card_id")]
        if not given_ids:
            return

        stmt = select(Card.id, Card.name, Card.type, Card.is_multi_spec, Card.spec_name, Card.spec_value).where(
            Card.id.in_(given_ids)
        )
        rows = (await self.session.execute(stmt)).all()
        card_info = {row[0]: row for row in rows}

        seen: Dict[tuple, str] = {}
        seen_card_ids: set = set()
        for rel in (card_relations or []):
            card_id = rel.get("card_id")
            info = card_info.get(card_id)
            if not info:
                continue
            # 同一张卡券重复关联（对接记录指向同一张卡等）发货侧会先去重，此处同样跳过
            if card_id in seen_card_ids:
                continue
            seen_card_ids.add(card_id)
            _, name, card_type, is_multi_spec, spec_name, spec_value = info
            source = rel.get("source") or "own"
            group_key = (source,) + card_spec_group(is_multi_spec, spec_name, spec_value)
            if group_key in seen:
                raise ValueError(
                    f"「{seen[group_key]}」与「{name}」同属同一来源且规格相同，"
                    f"同一商品同一来源同一规格只能配置一张卡券，发货时需唯一匹配。"
                    f"请先取消勾选「{seen[group_key]}」；多规格商品请分别绑定多规格卡券"
                )
            seen[group_key] = name

    async def update_item_card_relations(
        self,
        item_id: str,
        user_id: Optional[int],
        card_relations: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, int]:
        """
        更新商品关联的卡券列表（先删旧关联再插新关联）

        Args:
            item_id: 商品ID
            user_id: 用户ID；None 表示管理员作用域（按商品真实归属写入）
            card_relations: 卡券关联列表，每个元素含 card_id, source, dock_record_id

        Returns:
            {"added": 新增数量, "removed": 删除数量}
        """
        if user_id is None:
            # 管理员作用域：商品必须存在于目录且 owner 唯一，按商品真实 owner 写入
            item_owner_rows = (await self.session.execute(
                select(XYCatalogItem.owner_id).where(XYCatalogItem.item_id == item_id)
            )).all()
            owner_ids = {row[0] for row in item_owner_rows if row[0] is not None}
            if len(owner_ids) != 1:
                raise ValueError("商品不存在或无权操作")
            effective_user_id = next(iter(owner_ids))
        else:
            effective_user_id = user_id
            # 目录内商品必须归属用户；目录外孤儿 item_id 仅放行已有该用户历史关联的记录
            await self._validate_catalog_items_for_owner([item_id], effective_user_id)

        # 先校验卡券归属与对接关系合法，校验不过直接拒绝，避免删旧关联后才报错
        relations = card_relations or []
        given_card_ids = list({rel.get("card_id") for rel in relations if rel.get("card_id")})
        card_owner_map: Dict[int, int] = {}
        if given_card_ids:
            card_rows = (await self.session.execute(
                select(Card.id, Card.user_id).where(Card.id.in_(given_card_ids))
            )).all()
            card_owner_map = {row[0]: row[1] for row in card_rows}
            if any(cid not in card_owner_map for cid in given_card_ids):
                raise ValueError("存在无效的卡券，请刷新后重试")

        from common.models.dock_record import DockRecord
        for rel in relations:
            card_id = rel.get("card_id")
            if not card_id:
                continue
            source = rel.get("source") or "own"
            if source == "own":
                if card_owner_map.get(card_id) != effective_user_id:
                    raise ValueError("存在无权操作的卡券")
            elif source in ("dock_l1", "dock_l2"):
                expected_level = 1 if source == "dock_l1" else 2
                dock_record_id = rel.get("dock_record_id")
                if not dock_record_id:
                    raise ValueError("对接卡券关系无效或无权操作")
                dock_row = (await self.session.execute(
                    select(DockRecord.id).where(
                        DockRecord.id == dock_record_id,
                        DockRecord.user_id == effective_user_id,
                        DockRecord.card_id == card_id,
                        DockRecord.level == expected_level,
                        DockRecord.status == True,  # noqa: E712
                        DockRecord.owner_disabled == False,  # noqa: E712
                    )
                )).first()
                if not dock_row:
                    raise ValueError("对接卡券关系无效或无权操作")
            else:
                raise ValueError("对接卡券关系无效或无权操作")

        # 先校验同来源同规格唯一（发货只认唯一匹配），校验不过直接拒绝，避免删旧关联后才报错
        await self._validate_unique_card_per_source(card_relations)
        # 先判断商品是否多规格：单规格商品禁止绑定多规格卡券
        await self._validate_item_multi_spec_compatibility([item_id], given_card_ids)

        # 删除旧关联（限定归属目标用户，不删除其他用户在该商品下的关联）
        delete_result = await self.session.execute(
            text("DELETE FROM xy_card_item_relations WHERE item_id = :item_id AND user_id = :user_id"),
            {"item_id": item_id, "user_id": effective_user_id}
        )
        removed = delete_result.rowcount

        # 插入新关联（executemany 一次往返；允许同一 card_id 多条记录，
        # 通过 source+dock_record_id 区分）
        params = [
            {"user_id": effective_user_id, "card_id": rel.get("card_id"), "item_id": item_id,
             "source": rel.get("source", "own"),
             "dock_record_id": rel.get("dock_record_id") or 0}
            for rel in (card_relations or [])
            if rel.get("card_id")
        ]
        if params:
            await self.session.execute(
                text("""
                    INSERT INTO xy_card_item_relations
                    (user_id, card_id, item_id, source, dock_record_id, created_at, updated_at)
                    VALUES (:user_id, :card_id, :item_id, :source, :dock_record_id, NOW(), NOW())
                """),
                params,
            )
        added = len(params)

        await self.session.flush()
        return {"added": added, "removed": removed}

    async def batch_bind_cards_to_items(
        self,
        user_id: Optional[int],
        card_ids: List[int],
        item_ids: List[str],
    ) -> Dict[str, int]:
        """
        批量绑定卡券到商品（INSERT IGNORE 避免重复）
        
        Args:
            user_id: 用户ID；None 表示管理员作用域（要求所有卡券与商品归属同一 owner）
            card_ids: 卡券ID列表
            item_ids: 商品ID列表
            
        Returns:
            {"success_count": 成功数量, "fail_count": 失败数量}
        """
        clean_card_ids = list({c for c in (card_ids or []) if c})
        clean_item_ids = list({i for i in (item_ids or []) if i})
        if user_id is None:
            # 管理员作用域：要求所有卡券归属同一 owner，再按该 owner 校验商品/写入
            if not clean_card_ids:
                raise ValueError("请至少选择一个卡券")
            card_rows = (await self.session.execute(
                select(Card.id, Card.user_id).where(Card.id.in_(clean_card_ids))
            )).all()
            card_owner_ids = {row[1] for row in card_rows}
            if (
                len(card_rows) != len(clean_card_ids)
                or len(card_owner_ids) != 1
                or None in card_owner_ids
            ):
                raise ValueError("存在无权操作的卡券")
            effective_user_id = next(iter(card_owner_ids))
        else:
            effective_user_id = user_id
            # 校验卡券归属：所有 card_ids 都必须属于当前用户
            if clean_card_ids:
                owned_rows = (await self.session.execute(
                    select(Card.id).where(
                        Card.id.in_(clean_card_ids),
                        Card.user_id == effective_user_id,
                    )
                )).all()
                owned_ids = {row[0] for row in owned_rows}
                if any(cid not in owned_ids for cid in clean_card_ids):
                    raise ValueError("存在无权操作的卡券")
        # 校验商品归属：目录内商品必须属于目标用户；目录外孤儿 item_id 仅放行已有该用户历史关联的记录
        await self._validate_catalog_items_for_owner(clean_item_ids, effective_user_id)

        # M×N 组合一次 executemany 提交（INSERT IGNORE 去重）；rowcount 为实际新增总数
        params = [
            {"user_id": effective_user_id, "card_id": card_id, "item_id": item_id}
            for card_id in card_ids
            for item_id in item_ids
            if item_id
        ]
        success_count = 0
        fail_count = 0
        if params:
            try:
                result = await self.session.execute(
                    text("""
                        INSERT IGNORE INTO xy_card_item_relations
                        (user_id, card_id, item_id, dock_record_id, created_at, updated_at)
                        VALUES (:user_id, :card_id, :item_id, 0, NOW(), NOW())
                    """),
                    params,
                )
                success_count = result.rowcount if result.rowcount and result.rowcount > 0 else 0
            except Exception as e:
                logger.warning(f"批量绑定卡券到商品失败（共 {len(params)} 条）: {e}")
                fail_count = len(params)

        await self.session.flush()
        return {"success_count": success_count, "fail_count": fail_count}

    async def delete_relations_by_card_id(
        self,
        card_id: int,
        user_id: int | None = None,
    ) -> int:
        """
        删除卡券的所有关联记录（级联删除）
        
        Args:
            card_id: 卡券ID
            user_id: 用户ID；非 None 时要求卡券属于该用户
            
        Returns:
            删除的记录数
        """
        if user_id is not None:
            owned = (await self.session.execute(
                select(Card.id).where(Card.id == card_id, Card.user_id == user_id)
            )).first()
            if not owned:
                return 0
        result = await self.session.execute(
            text("DELETE FROM xy_card_item_relations WHERE card_id = :card_id"),
            {"card_id": card_id}
        )
        return result.rowcount

    async def delete_relations_by_item_id(self, item_id: str) -> int:
        """
        删除商品的所有关联记录（级联删除）
        
        Args:
            item_id: 商品ID
            
        Returns:
            删除的记录数
        """
        result = await self.session.execute(
            text("DELETE FROM xy_card_item_relations WHERE item_id = :item_id"),
            {"item_id": item_id}
        )
        return result.rowcount

    async def delete_relation_by_card_and_item(
        self,
        card_id: int,
        item_id: str,
        user_id: int | None = None,
    ) -> bool:
        """
        删除指定卡券与指定商品的关联记录
        
        Args:
            card_id: 卡券ID
            item_id: 商品ID
            user_id: 用户ID；非 None 时校验商品归属并限定关联记录属于该用户
            
        Returns:
            是否成功删除
        """
        if user_id is not None:
            # 商品属于其他用户时直接拒绝
            item_owner_rows = (await self.session.execute(
                select(XYCatalogItem.owner_id).where(XYCatalogItem.item_id == item_id)
            )).all()
            if any(row[0] != user_id for row in item_owner_rows):
                return False
            # 卡券可能是供应商的自有卡，不能按 Card.user_id 校验；
            # 关联表 user_id 对自有与对接关系均记录为当前用户，据此限定归属。
            result = await self.session.execute(
                text(
                    "DELETE FROM xy_card_item_relations "
                    "WHERE card_id = :card_id AND item_id = :item_id AND user_id = :user_id"
                ),
                {"card_id": card_id, "item_id": item_id, "user_id": user_id}
            )
        else:
            result = await self.session.execute(
                text("DELETE FROM xy_card_item_relations WHERE card_id = :card_id AND item_id = :item_id"),
                {"card_id": card_id, "item_id": item_id}
            )
        removed = result.rowcount
        if removed > 0:
            logger.info(f"删除卡券-商品关联: card_id={card_id}, item_id={item_id}")
        return removed > 0

    async def batch_delete_relations_by_item_ids(
        self,
        item_ids: List[str],
        user_id: int | None = None,
    ) -> int:
        """
        批量清空多个商品的所有卡券关联记录
        
        Args:
            item_ids: 商品ID列表
            user_id: 用户ID；非 None 时只删除当前用户或其名下商品的相关关联
            
        Returns:
            删除的关联表记录总数
        """
        if not item_ids:
            return 0
        # 1. 删除关联表记录
        if user_id is not None:
            del_stmt = text(
                "DELETE FROM xy_card_item_relations "
                "WHERE item_id IN :item_ids "
                "AND (user_id = :user_id OR item_id IN ("
                "SELECT item_id FROM xy_catalog_items WHERE owner_id = :user_id))"
            ).bindparams(bindparam("item_ids", expanding=True))
            result = await self.session.execute(
                del_stmt, {"item_ids": item_ids, "user_id": user_id}
            )
        else:
            del_stmt = text(
                "DELETE FROM xy_card_item_relations WHERE item_id IN :item_ids"
            ).bindparams(bindparam("item_ids", expanding=True))
            result = await self.session.execute(del_stmt, {"item_ids": item_ids})
        removed = result.rowcount

        await self.session.flush()
        logger.info(f"批量清空商品关联卡券: 商品数={len(item_ids)}, 删除关联记录={removed}")
        return removed

    # ==================== 内部方法 ====================

    async def _query_cards_with_source(self, item_id: str) -> List[tuple]:
        """
        从关联表查询商品关联的启用卡券，同时返回 source 和 dock_record_id。
        不使用 .scalars() 以避免 SQLAlchemy identity map 去重。
        
        Args:
            item_id: 商品ID
            
        Returns:
            [(Card, source, dock_record_id), ...] 元组列表
        """
        stmt = (
            select(Card, CardItemRelation.source, CardItemRelation.dock_record_id)
            .join(
                CardItemRelation,
                Card.id == CardItemRelation.card_id,
            )
            .where(
                CardItemRelation.item_id == item_id,
                Card.enabled == True,
            )
        )
        result = await self.session.execute(stmt)
        return list(result.all())

    def _match_card_dicts_by_spec(
        self,
        card_dicts: List[Dict[str, Any]],
        spec_name: Optional[str],
        spec_value: Optional[str],
    ) -> List[Dict[str, Any]]:
        """
        根据规格信息过滤匹配的卡券
        
        匹配规则：
        - 有规格信息时：多规格卡券需 spec_name+spec_value 完全匹配
        - 无规格信息时：只返回非多规格卡券（通用卡券）
        
        Args:
            card_dicts: 卡券字典列表
            spec_name: 规格名称
            spec_value: 规格值
            
        Returns:
            匹配的卡券字典列表
        """
        matched = []
        has_spec_info = bool(spec_name and spec_value)
        
        for cd in card_dicts:
            if cd.get("is_multi_spec"):
                if has_spec_info:
                    card_sn = (cd.get("spec_name") or '').strip().lower()
                    card_sv = (cd.get("spec_value") or '').strip().lower()
                    input_sn = spec_name.strip().lower()
                    input_sv = spec_value.strip().lower()
                    
                    if card_sn == input_sn and card_sv == input_sv:
                        matched.append(cd)
                        logger.info(f"多规格卡券匹配成功: {cd.get('name')} [{spec_name}:{spec_value}]")
                    else:
                        logger.debug(
                            f"多规格卡券匹配失败: 卡券[{cd.get('spec_name')}:{cd.get('spec_value')}] "
                            f"vs 订单[{spec_name}:{spec_value}]"
                        )
            else:
                if not has_spec_info:
                    matched.append(cd)
        
        return matched

    @staticmethod
    def _card_to_dict(card: Card) -> Dict[str, Any]:
        """
        将 Card 对象转换为字典
        
        Args:
            card: Card 对象
            
        Returns:
            卡券字典
        """
        # 解析 api_config JSON
        api_config = None
        if card.api_config:
            try:
                api_config = json.loads(card.api_config)
            except (json.JSONDecodeError, TypeError):
                api_config = card.api_config

        # 解析 image_urls JSON
        image_urls = None
        if card.image_urls:
            try:
                image_urls = json.loads(card.image_urls)
            except (json.JSONDecodeError, TypeError):
                image_urls = None

        return {
            "id": card.id,
            "user_id": card.user_id,
            "name": card.name,
            "type": card.type,
            "description": card.description,
            "enabled": card.enabled,
            "delay_seconds": card.delay_seconds or 0,
            "use_no_logistics_form": bool(card.use_no_logistics_form),
            "delivery_count": card.delivery_count,
            "is_multi_spec": card.is_multi_spec or False,
            "spec_name": card.spec_name,
            "spec_value": card.spec_value,
            "low_stock_threshold": card.low_stock_threshold if card.low_stock_threshold is not None else 3,
            "pool_account_id": card.pool_account_id,
            "pool_item_id": card.pool_item_id,
            "api_config": api_config,
            "text_content": card.text_content,
            "data_content": card.data_content,
            "image_url": card.image_url,
            "image_urls": image_urls,
            "created_at": safe_isoformat(card.created_at),
            "updated_at": safe_isoformat(card.updated_at),
        }
