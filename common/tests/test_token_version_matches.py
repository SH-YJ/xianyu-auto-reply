"""common.utils.crypto.security.token_version_matches 单元测试。

运行方式（在仓库根目录执行）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_token_version_matches -v

重点覆盖：token_ver / current_version 的异常类型分支，尤其是
int(float('inf')) 会抛 OverflowError（此前 except 只接 TypeError/ValueError 会逃逸）。
"""
from __future__ import annotations

import os
import sys
import unittest

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from common.utils.crypto.security import token_version_matches  # noqa: E402


class TokenVersionMatchesTests(unittest.TestCase):
    def test_missing_ver_is_invalid(self):
        self.assertFalse(token_version_matches(None, 1))

    def test_bool_ver_is_invalid(self):
        # bool 是 int 子类，但显式视为无效，避免 True==1 之类误匹配
        self.assertFalse(token_version_matches(True, 1))
        self.assertFalse(token_version_matches(False, 0))

    def test_matching_and_mismatched_versions(self):
        self.assertTrue(token_version_matches(1, 1))
        self.assertTrue(token_version_matches("2", 2))
        self.assertFalse(token_version_matches(1, 2))
        self.assertFalse(token_version_matches("abc", 1))
        self.assertFalse(token_version_matches([], 1))
        self.assertFalse(token_version_matches({}, 1))

    def test_none_current_version_defaults_to_zero(self):
        self.assertTrue(token_version_matches(0, None))
        self.assertTrue(token_version_matches("0", None))
        self.assertFalse(token_version_matches(1, None))

    def test_overflow_error_is_caught(self):
        # int(float('inf')) 抛 OverflowError（而非 TypeError/ValueError），必须视为无效而非逃逸
        self.assertFalse(token_version_matches(float("inf"), 1))
        self.assertFalse(token_version_matches(float("-inf"), 1))
        self.assertFalse(token_version_matches(float("nan"), 1))
        self.assertFalse(token_version_matches("inf", 1))
        self.assertFalse(token_version_matches(float("inf"), None))


if __name__ == "__main__":
    unittest.main()
