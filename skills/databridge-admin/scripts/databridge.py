#!/usr/bin/env python3
"""管理数桥 DataBridge 的接口。只用 Python 标准库。

环境变量：
  DATABRIDGE_URL   服务地址，如 http://databridge.example:8080
  X_TELE_TOKEN     本人的身份令牌（只从环境变量读取，不会输出）

退出码：0 成功；1 失败；3 需要用户确认，影响信息已输出，什么都没有改变。
"""
import argparse
import http.client
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

CONFIRM_NEEDED = 40913
# 试运行最多等 SQL 的超时上限（120 秒）；删除要等存储的数据清理完。
TIMEOUTS = {"test": 150, "test-new": 150, "delete": 300}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the token to whatever address it names."""

    def redirect_request(self, *_args):
        return None


def fail(message, code=1):
    print(message, file=sys.stderr)
    sys.exit(code)


def show(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def call(args, method, path, query=None, body=None):
    base = os.environ.get("DATABRIDGE_URL", "").rstrip("/")
    token = os.environ.get("X_TELE_TOKEN", "")
    if not base.startswith(("http://", "https://")):
        fail("请设置环境变量 DATABRIDGE_URL，如 http://databridge.example:8080")
    if not token:
        fail("环境变量 X_TELE_TOKEN 为空，请让用户重新登录")
    query = {key: value for key, value in (query or {}).items() if value is not None}
    url = base + "/agent/v1" + path + ("?" + urllib.parse.urlencode(query) if query else "")
    headers = {"X-Tele-Token": token, "Accept": "application/json"}
    if args.tenant:
        headers["X-DataBridge-Tenant"] = args.tenant
    data = None
    if body is not None:
        data = json.dumps({key: value for key, value in body.items() if value is not None}, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=TIMEOUTS.get(args.command, 60)) as response:
            return json.loads(response.read().decode())
    except urllib.error.HTTPError as error:
        text = error.read().decode(errors="replace")
        try:
            result = json.loads(text)
        except ValueError:
            result = {}
        message = result.get("message") or "服务器返回了无法识别的内容"
        if result.get("code") == CONFIRM_NEEDED:
            show({"needsConfirm": True, "impact": result.get("impact"), "confirm": result.get("confirm")})
            fail(f"还没有执行。请把影响告诉用户，得到同意后加上 --confirm {result.get('confirm')} 重新运行。", 3)
        hint = ""
        if error.code == 401 or (error.code == 502 and "成功判定字段" in message):
            hint = "\n身份令牌无效或已过期：请用户重新登录，不要重试。"
        fail(f"HTTP {error.code}：{message}（request_id：{result.get('request_id', '无')}）{hint}")
    except (OSError, http.client.HTTPException, ValueError) as error:
        hint = "" if method == "GET" or args.command.startswith(("check-", "test")) else "\n操作可能已经执行：先用 list 或 get 查看现在的状态，不要直接重试。"
        fail(f"无法访问 DataBridge 或没有收到完整响应：{getattr(error, 'reason', error)}{hint}")


def read_json(path):
    try:
        if path == "-":
            value = json.load(sys.stdin)
        else:
            with open(path, encoding="utf-8") as file:
                value = json.load(file)
    except (OSError, ValueError) as error:
        fail(f"无法读取 {path}：{error}")
    if not isinstance(value, dict):
        fail(f"{path} 的内容必须是 JSON 对象")
    return value


def parse_args():
    parser = argparse.ArgumentParser(description="管理 DataBridge 的接口")
    parser.add_argument("--tenant", help="租户编码；只有一个可用租户时可以省略")
    commands = parser.add_subparsers(dest="command", required=True, metavar="命令")

    def command(name, text, *names):
        added = commands.add_parser(name, help=text, description=text)
        for item in names:
            if item == "file":
                added.add_argument("file", help="JSON 文件，- 表示标准输入")
            elif item == "confirm":
                added.add_argument("--confirm", metavar="编码", help="用户同意后填写接口编码")
            elif item == "params":
                added.add_argument("--params", metavar="文件", help="请求参数的 JSON 文件，如 {\"start_date\": \"2026-01-01\"}")
            else:
                added.add_argument(item, type=int)
        return added

    command("me", "当前账号、统一工号和可用租户")
    command("options", "可用的数据源、身份连接、项目和授权规则集")
    command("directory", "授权规则可用的部门、岗位和用工方式").add_argument("--search", help="只列出包含这些文字的")
    listing = command("list", "接口列表")
    listing.add_argument("--search", help="按名称、编码或路径查找")
    listing.add_argument("--project", type=int, help="项目 ID")
    command("get", "接口的配置和 version", "id")
    command("versions", "历史版本；给出版本号时显示当时的配置", "id").add_argument("number", type=int, nargs="?", metavar="版本号")
    command("check-new", "校验新接口的配置，不保存", "file")
    command("test-new", "试运行还没有保存的新接口，最多 20 行", "file", "params")
    command("create", "新建接口，结果为停用状态", "file")
    command("check-change", "校验修改并显示差异，不保存；文件只写要改的字段", "id", "version", "file")
    command("change", "保存修改；文件只写要改的字段", "id", "version", "file", "confirm")
    command("test", "试运行接口，最多 20 行", "id", "params").add_argument("--changes", metavar="文件", help="同时试用还没有保存的修改")
    command("enable", "启用接口", "id", "version")
    command("disable", "停用接口", "id", "version", "confirm")
    command("delete", "删除已停用的接口", "id", "version", "confirm")
    command("check-restore", "显示恢复到某个历史版本的差异，不保存", "id", "version", "to")
    command("restore", "恢复到某个历史版本", "id", "version", "to", "confirm")
    return parser.parse_args()


def run(args):
    name = args.command
    optional = lambda path: read_json(path) if path else None
    if name in ("me", "options"):
        return call(args, "GET", f"/{name}")
    if name == "directory":
        return call(args, "GET", "/directory", {"search": args.search})
    if name == "list":
        return call(args, "GET", "/apis", {"search": args.search, "projectId": args.project})
    if name == "test-new":
        return call(args, "POST", "/apis/test", None, {"changes": read_json(args.file), "params": optional(args.params)})
    if name in ("check-new", "create"):
        return call(args, "POST", "/apis", {"dryRun": "true"} if name == "check-new" else None, read_json(args.file))
    path = f"/apis/{args.id}"
    if name == "get":
        return call(args, "GET", path)
    if name == "versions":
        return call(args, "GET", path + "/versions" + ("" if args.number is None else f"/{args.number}"))
    if name == "test":
        return call(args, "POST", "/apis/test", None, {"id": args.id, "changes": optional(args.changes), "params": optional(args.params)})
    if name == "check-change":
        return call(args, "PATCH", path, {"dryRun": "true"}, {"version": args.version, "changes": read_json(args.file)})
    if name == "change":
        return call(args, "PATCH", path, None, {"version": args.version, "changes": read_json(args.file), "confirm": args.confirm})
    if name == "check-restore":
        return call(args, "POST", path + "/restore", {"dryRun": "true"}, {"version": args.version, "to": args.to})
    if name == "restore":
        return call(args, "POST", path + "/restore", None, {"version": args.version, "to": args.to, "confirm": args.confirm})
    if name == "delete":
        return call(args, "DELETE", path, {"version": args.version, "confirm": args.confirm})
    body = {"version": args.version}
    if name == "disable":
        body["confirm"] = args.confirm
    return call(args, "POST", f"{path}/{name}", None, body)


if __name__ == "__main__":
    arguments = parse_args()
    show(run(arguments))
