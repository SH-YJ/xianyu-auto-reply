"""openpyxl 导出通用工具。

从 ``account_export.py`` 提取的公共写入逻辑，供各业务导出复用：
- 所有单元格以字符串写入并固定文本格式，避免数字精度丢失或 .0 后缀
- 简单估算列宽
"""
from __future__ import annotations

import io
import json
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from openpyxl import Workbook


def excel_value_to_str(value) -> str:
    """将任意值转为字符串，避免Excel自动转数字。None转为空字符串。"""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, float):
        # 避免 .0 后缀：如果是整数值就去掉小数部分
        if value == int(value):
            return str(int(value))
        return str(value)
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return _escape_formula(str(value))


# Excel 公式注入（CWE-1236）：openpyxl 会把 = 开头的字符串按公式存储，
# 用户打开文件时被求值（如 =WEBSERVICE(...) 可外传数据）。外部输入（聊天内容、
# 昵称等）可能以 =/+/-/@ 开头，前置制表符使其按文本存储；number_format='@' 只
# 控制显示格式，不能阻止公式存储。
_FORMULA_PREFIXES = ("=", "+", "-", "@")


def _escape_formula(text: str) -> str:
    """以公式特征字符开头的字符串前置制表符，强制按文本处理"""
    if text.startswith(_FORMULA_PREFIXES):
        return "\t" + text
    return text


def write_excel_sheet(
    wb: "Workbook", sheet_name: str, headers: list[str], rows: list[list]
) -> None:
    """向工作簿写入一个Sheet，所有单元格设为文本格式并做公式注入转义。"""
    from openpyxl.utils import get_column_letter

    ws = wb.create_sheet(title=sheet_name)
    # 写表头
    for col_idx, header in enumerate(headers, 1):
        ws.cell(row=1, column=col_idx, value=header)
    # 写数据行
    for row_idx, row_data in enumerate(rows, 2):
        for col_idx, value in enumerate(row_data, 1):
            cell = ws.cell(row=row_idx, column=col_idx, value=excel_value_to_str(value))
            # 设置为文本格式，防止Excel自动转换
            cell.number_format = '@'
    # 自动调整列宽（简单估算）
    for col_idx in range(1, len(headers) + 1):
        col_letter = get_column_letter(col_idx)
        max_len = len(str(headers[col_idx - 1]))
        for row_idx in range(2, min(len(rows) + 2, 50)):  # 只取前50行估算
            cell_val = ws.cell(row=row_idx, column=col_idx).value or ""
            max_len = max(max_len, min(len(str(cell_val)), 60))
        ws.column_dimensions[col_letter].width = max_len + 2


def build_excel_bytes(wb: "Workbook") -> io.BytesIO:
    """保存工作簿到内存 BytesIO（调用方负责 close 工作簿）"""
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf
