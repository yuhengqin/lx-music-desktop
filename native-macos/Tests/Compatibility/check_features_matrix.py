#!/usr/bin/env python3
"""只读核对 P0-01 的 Markdown 表格和旧版源码，不加载或执行应用。"""

import ast
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
HEADER = "类别 标识 入口与功能 默认值或前提 旧实现 对照用例 迁移任务 状态 已知差异".split()
KINDS = set("功能 菜单 快捷键 语言 配置 新年 均衡器 混响 协议 接口 套件 对照 回归".split())
# 手工拆分的场景没有一一对应的源码枚举。增删场景时同步复核冻结行数。
MANUAL_COUNTS = {"功能": 183, "菜单": 11, "对照": 9}


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def unique(pairs, source):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"{source} 重复标识 {key}")
        result[key] = value
    if not result:
        raise ValueError(f"{source} 未解析到条目")
    return result


def plan_tasks():
    plan = read("doc/macos-native-rewrite-plan.md")
    ids = re.findall(r"^- \[[ xX]\] \*\*([A-Z0-9-]+) ", plan, re.M)
    limits = {"P0-": 6, "A": 8, "B": 7, "C": 6, "D": 5, "E": 5,
              "F": 5, "G": 5, "H": 4, "Z": 2}
    expected = {f"{prefix}{n:02}" for prefix, end in limits.items() for n in range(1, end + 1)}
    if len(ids) != len(expected) or set(ids) != expected:
        raise ValueError("计划任务与冻结的 53 项不一致，请核对任务行、重复项和编号")
    return expected


def block(source, start):
    # 只接受当前声明格式，结构变化必须报错，不能悄悄缩小覆盖分母。
    if source.count(start) != 1:
        raise ValueError(f"无法唯一定位 {start}")
    body, end, _ = source.split(start)[1].partition("\n}")
    if not end:
        raise ValueError(f"未找到结束位置 {start}")
    return re.sub(r"(?m)^[ \t]*//.*$", "", body)


def entries(body, pattern, source):
    pos = 0
    for match in re.finditer(pattern, body):
        if body[pos:match.start()].strip():
            raise ValueError(f"{source} 有未解析内容 {body[pos:match.start()].strip()[:60]}")
        yield match.groups()
        pos = match.end()
    if body[pos:].strip():
        raise ValueError(f"{source} 有未解析内容 {body[pos:].strip()[:60]}")


def settings():
    source = read("src/common/defaultSetting.ts")
    body = block(source, "const defaultSetting: LX.AppSetting = {")
    mac = {"isMac ? 'left' : 'right'": "'left'", "!isMac": "false", "isWin": "false"}
    pairs = entries(body, r"(?m)^  ('[\w.]+'|\w+): (.+),$", "defaultSetting.ts")
    defaults = unique(((k.strip("'"), mac.get(v, v)) for k, v in pairs), "defaultSetting.ts")
    body = block(source, "if (new Date().getMonth() < 2) {")
    overrides = unique(entries(body, r"(?m)^  defaultSetting\['([\w.]+)'\] = (.+)$", "新年覆盖"), "新年覆盖")
    if not overrides.keys() <= defaults.keys():
        raise ValueError("新年覆盖引用了未知配置")
    return defaults, overrides


def hotkeys():
    body = block(read("src/common/hotKey.ts"), "const hotKey = {")
    groups = entries(body, r"(?ms)^  (\w+): \{(.*?)^  \},$", "hotKey.ts")
    action = (r"(?m)^    (\w+): \{\s*name: '(\w+)',\s*action: '(\w+)',"
              r"\s*type: '',\s*\},$")
    for group, actions in unique(groups, "快捷键分组").items():
        for key, name, event in entries(actions, action, group):
            if name != event:
                raise ValueError(f"{group}.{key} 的 name 与 action 不同，须分别核对")
            yield f"{group}.{key}", f"{group}_{event}"


def language_info(item):
    fields = []
    for key in ("country", "alternate", "fallback"):
        value = item.get(key, "缺省")
        fields.append(f"{key}={value if isinstance(value, str) else json.dumps(value)}")
    return item["name"], ", ".join(fields)


def other_entries():
    """由实际分发和注册项取键，避免把注释和未注册的音频文件计入。"""
    def keys(pattern, path):
        return unique(((k, {}) for k in re.findall(pattern, read(path), re.M)), path)

    player = "src/renderer/plugins/player/index.ts"
    links = {}
    for group, file in (("music", "useMusicAction.js"), ("songlist", "useSonglistAction.js"),
                        ("player", "usePlayerAction.ts")):
        dispatch = block(read("src/renderer/core/useApp/useDeeplink/" + file), "switch (action) {")
        actions = re.findall(r"^\s*case '(\w+)':", dispatch, re.M)
        if not actions:
            raise ValueError(f"{file} 未解析到协议动作")
        for action in actions:
            links[f"lxmusic://{group}/{action}"] = {}

    runner = read("tests/run-electron-tests.cjs")
    suite_list = re.search(r"const suites = (\[.*?\n\])", runner, re.S)
    if not suite_list:
        raise ValueError("未找到 Electron 套件声明")
    suites = ast.literal_eval(suite_list[1])
    suite_rows = unique(((name, {"旧实现": "`" + " ".join(args).removeprefix("tests/") + "`"})
                         for name, args in suites), "Electron 套件")
    return {
        "协议": ("URL Scheme", links),
        "接口": ("OpenAPI", keys(r"^\s*case '(/[^']+)':", "src/main/modules/openApi/index.ts")),
        "均衡器": ("均衡器预设", keys(r"^  \{ name: '(\w+)', hz31:", player)),
        "混响": ("混响预设", keys(r"^  \{ name: '\w+', mainGain: .* source: '([^']+)'", player)),
        "套件": ("Electron 套件", suite_rows),
    }


def matrix_rows(markdown):
    # 仅承认完整表头和分隔行之后连续的九列表格。
    state = "正文"
    for number, line in enumerate(markdown.splitlines(), 1):
        if "<!--" in line or line.lstrip().startswith(("~~~", "```")):
            raise ValueError(f"第 {number} 行含注释或代码围栏，请用普通正文和表格")
        if "|" not in line:
            if state in ("表头", "分隔"):
                raise ValueError(f"第 {number} 行之前表格不完整")
            state = "正文"
            continue
        if not line.startswith("|") or not line.endswith("|"):
            raise ValueError(f"第 {number} 行表格边界错误")
        cells = [c.strip() for c in line[1:-1].split("|")]
        if len(cells) != len(HEADER):
            raise ValueError(f"第 {number} 行列数错误")
        if state == "正文" and cells == HEADER:
            state = "表头"
        elif state == "表头" and all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
            state = "分隔"
        elif state in ("分隔", "数据"):
            state = "数据"
            yield number, cells
        else:
            raise ValueError(f"第 {number} 行缺少标准表头或分隔行")
    if state in ("表头", "分隔"):
        raise ValueError("末尾表格不完整")


def check(markdown):
    legal = plan_tasks()
    defaults, overrides = settings()
    actions = unique(hotkeys(), "hotKey.ts")
    locales = unique(((item["locale"], language_info(item))
                      for item in json.loads(read("src/lang/languages.json"))), "languages.json")
    expected = {
        "配置": ("defaultSetting.ts 键", {k: {"默认值或前提": f"`{v}`"} for k, v in defaults.items()}),
        "新年": ("新年覆盖", {k: {"默认值或前提": f"`{v}`"} for k, v in overrides.items()}),
        "快捷键": ("hotKey.ts 动作", {k: {"旧实现": f"`{v}`"} for k, v in actions.items()}),
        "语言": ("languages.json 语言", {k: {"入口与功能": name, "默认值或前提": meta}
                                   for k, (name, meta) in locales.items()}),
        **other_entries(),
    }
    errors = []
    seen = defaultdict(dict)
    assigned = defaultdict(set)
    used = set()
    tests = Counter()
    count = 0
    invalid = 0
    for number, cells in matrix_rows(markdown):
        count += 1
        row = dict(zip(HEADER, cells))
        kind = row["类别"]
        match = re.fullmatch(r"`([^`\s]+)`", row["标识"])
        if kind not in KINDS or not match or not all(cells[:6] + cells[7:]):
            errors.append(f"第 {number} 行类别、标识或必填列错误")
            invalid += 1
            continue
        key = match[1]
        where = f"第 {number} 行 {kind} {key}"
        if row["状态"] == "已通过" and re.search(r"未测|未验证|待外网验证|待联调", row["已知差异"]):
            errors.append(f"{where} 仍注明未验证内容，请核对通过范围和状态")
        if key in seen[kind]:
            errors.append(f"{where} 与第 {seen[kind][key]} 行重复")
        seen[kind][key] = number
        tasks = [v.strip() for v in row["迁移任务"].split(",")]
        unknown = set(tasks) - legal
        problem = None
        if "" in tasks:
            problem = "迁移任务为空"
        elif unknown:
            problem = f"未知任务 {sorted(unknown)}"
        elif len(tasks) != len(set(tasks)):
            problem = "任务编号重复"
        if problem:
            errors.append(f"{where} {problem}")
            invalid += 1
        else:
            assigned[kind].add(key)
            used.update(tasks)
        if kind in expected:
            for field, value in expected[kind][1].get(key, {}).items():
                if row[field] != value:
                    errors.append(f"{where} 的{field}应为 {value}")
        if kind == "回归":
            tests.update(row["旧实现"].strip("`").split("、"))

    for kind, (label, items) in expected.items():
        missing = items.keys() - seen[kind].keys()
        extra = seen[kind].keys() - items.keys()
        unassigned = (items.keys() & seen[kind].keys()) - assigned[kind]
        print(f"{label} 总数 {len(items)}，已覆盖 {len(items) - len(missing)}，"
              f"缺失 {len(missing)}，未分配 {len(unassigned)}")
        if missing or extra:
            errors.append(f"{label} 缺失 {sorted(missing)}，多余 {sorted(extra)}")

    for kind in KINDS - seen.keys():
        errors.append(f"缺少整类表格 {kind}")
    for kind, total in MANUAL_COUNTS.items():
        if len(seen[kind]) != total:
            errors.append(f"{kind} 唯一条目应为 {total} 行，实际 {len(seen[kind])} 行")
    test_dir = ROOT / "tests"
    files = Counter(p.relative_to(test_dir).as_posix() for pattern in ("*.test.cjs", "heart-mode/*.test.cjs")
                    for p in test_dir.glob(pattern))
    if tests != files:
        errors.append(f"回归映射缺失 {list(files - tests)}，多余或重复 {list(tests - files)}")
    print(f"单元与集成测试文件 {sum(files.values())} 个，映射 {sum(tests.values())} 次")
    print(f"features.md 共 {count} 行，未分配 {invalid}，"
          f"引用 {len(used)} 个不同任务，计划合法集合 {len(legal)} 项")
    for error in errors:
        print(error, file=sys.stderr)
    if not errors:
        print("校验通过，全部任务编号合法")
    return int(bool(errors))


if __name__ == "__main__":
    try:
        sys.exit(check(read(HERE / "features.md")))
    except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
        sys.exit(f"校验失败，{error}")
