# -*- coding: utf-8 -*-
"""P2-前端#2：zustand 全量订阅 → selector 订阅（单行解构的机械转换）。

任何不匹配的残留点都会列出，不做半吊子转换。
"""
import re
import pathlib

ROOT = pathlib.Path(r"D:\Codes\xianyu-auto-reply-main\frontend\src")
STORES = ["useAuthStore", "useMenuVisibilityStore", "useUIStore", "useTabsStore"]
PATTERN = re.compile(
    r"^(\s*)const \{([^}]+)\} = (" + "|".join(STORES) + r")\(\)[ \t]*$",
    re.M,
)

def repl(m: re.Match) -> str:
    indent, fields_str, store = m.group(1), m.group(2), m.group(3)
    fields = [f.strip() for f in fields_str.split(",") if f.strip()]
    lines = []
    for f in fields:
        if ":" in f:
            orig, alias = [x.strip() for x in f.split(":", 1)]
            lines.append(f"{indent}const {alias} = {store}((s) => s.{orig})")
        else:
            lines.append(f"{indent}const {f} = {store}((s) => s.{f})")
    return "\n".join(lines)

total_sites = 0
files_changed = 0
leftovers = []

for path in sorted(ROOT.rglob("*.ts*")):
    if "node_modules" in str(path):
        continue
    src = path.read_text(encoding="utf-8")
    new, n = PATTERN.subn(repl, src)
    if n:
        path.write_text(new, encoding="utf-8")
        total_sites += n
        files_changed += 1

# 残留检查：仍存在的无参全量订阅（多行解构或带行内注释的写法）
residual = []
for store in STORES:
    for path in sorted(ROOT.rglob("*.ts*")):
        src = path.read_text(encoding="utf-8")
        for i, line in enumerate(src.splitlines(), 1):
            if re.search(r"= " + store + r"\(\)", line):
                residual.append(f"{path.relative_to(ROOT.parent)}:{i}: {line.strip()[:100]}")

print(f"converted: {total_sites} sites in {files_changed} files")
print(f"residual no-arg calls: {len(residual)}")
for r in residual[:30]:
    print("  LEFTOVER:", r)
