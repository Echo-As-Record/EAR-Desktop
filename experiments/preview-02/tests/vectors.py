"""Preview 0.2 / R1: offline, per-vector execution ledger. Python 3.11+.

Run with python3 -I -B -S tests/vectors.py from the isolated preview directory.
Only the bundled synthetic fixtures are used. No server, HTTP, DNS, SDK or real data.
"""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from copy import deepcopy as clone
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

if not __debug__:
    raise SystemExit("Assertions must be enabled")
sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
COMMIT = json.loads((ROOT / "baseline.json").read_bytes())["commit"]
BASE = ROOT / ".cache"
SRC = BASE / "upstream" / COMMIT[:7] / "developer-preview"
UI = SRC / "ui"
OUT = BASE / "evidence"
if not (UI / "bindings.py").is_file():
    raise SystemExit("Missing Preview 0.2: run npm run setup first")
OUT.mkdir(mode=0o700, exist_ok=True)
if OUT.is_symlink():
    raise SystemExit("Expected a private evidence directory")


def restrict(event, _):
    if event.startswith(("socket.", "subprocess.", "os.system", "os.exec", "os.spawn")):
        raise RuntimeError("This validator does not use network or child processes")


sys.addaudithook(restrict)
sys.path.insert(0, str(SRC))
from ui.bindings import Editor, select_variant  # noqa: E402 -- isolated fixture path
from ui.engine import Problem  # noqa: E402
from ui.gateway import Gateway  # noqa: E402
from ui.ids import new_id  # noqa: E402
from ui.validate import Invalid, read_json, validate_call, validate_page, validate_bundle  # noqa: E402

DAY = "2026-12-21"
E = UI / "examples"
kind_sizes = {"rejections": 22, "access": 30, "interactions": 29, "markdown": 20}
groups = {k: read_json(UI / "cases" / (k + ".json")) for k in kind_sizes}
calls = {c["id"]: c for c in read_json(E / "calls.json")}
catalog = read_json(E / "catalog.json")["modules"]
apps = {
    k: next(m for m in catalog if m["id"] == v["request"]["app_id"])
    for k in ["report", "rehearsal"]
    for v in [calls[k + ".load"]]
}
pages = {k: read_json(E / (k + ".page.json")) for k in apps}
ids = [v["id"] for vs in groups.values() for v in vs]
assert len(set(ids)) == len(ids) == sum(kind_sizes.values()) and len(calls) == 9
assert {k: len(v) for k, v in groups.items()} == kind_sizes
assert all(re.fullmatch("[a-z0-9-]+", x) for x in ids)
assert all(
    isinstance(v, dict) and "expect" in v
    for k in ["interactions", "access", "markdown"]
    for v in groups[k]
)
validate_bundle(UI)
ledger = []
refs = Counter()


def note(group, case, status, evidence, missing=None, **extra):
    ledger.append(
        dict(
            group=group,
            id=case["id"],
            status=status,
            evidence=evidence,
            missing=missing or [],
            **extra,
        )
    )


def req(label, **overrides):
    r = clone(calls[label]["request"])
    r["arguments"].update(overrides)
    validate_call(r)
    return r


def post(g, r):
    return g.dispatch("alpha", "POST", "/app-calls", r)


def grant(g, permissions, scopes=(), enabled=True):
    path = "/modules/" + apps["report"]["installation_id"]
    state = g.dispatch("alpha", "GET", path)[1]
    return g.dispatch(
        "alpha",
        "PUT",
        path + "/access",
        {
            "base_policy_revision": state["policy_revision"],
            "enabled": enabled,
            "granted_permissions": list(permissions),
            "granted_scope_ids": list(scopes),
        },
    )


def control(g, action, **kw):
    return g.dispatch(
        "alpha",
        "POST",
        "/_preview/control",
        {"installation_id": apps["report"]["installation_id"], "action": action, **kw},
    )


def fails(fn, status, code):
    try:
        fn()
    except Problem as exc:
        assert (exc.status, exc.code) == (status, code), (exc.status, exc.code, status, code)
        return f"{status} {code}"
    raise AssertionError("Expected problem: " + code)


def rejects(fn, why):
    try:
        fn()
    except ValueError as exc:
        assert why in str(exc), (why, str(exc))
        return
    raise AssertionError("Expected rejection: " + why)


def seed(g, page="report"):
    e = Editor(apps[page], pages[page], DAY)
    original = calls[page + ".load"]["response"][e.doc]
    r = req(page + ".save", base_revision=None, request_id=new_id(), **{e.field: original[e.field]})
    # The fixture r1 is a symbolic token; create it through the real in-memory write path.
    with patch("ui.engine.secrets.token_hex", return_value=original["revision"]):
        status, stored = post(g, r)
    assert status == 200 and stored["revision"] == original["revision"]
    return stored


def rejection(v):
    t = v["target"]
    page = t.endswith(".page")
    data = clone(pages[t[:-5]] if page else calls[t]["request"])
    refs[t] += 1
    ptr = v["set_pointer"]
    assert ptr.startswith("/")
    obj = data
    *parts, last = [x.replace("~1", "/").replace("~0", "~") for x in ptr[1:].split("/")]
    for part in parts:
        obj = obj[int(part)] if isinstance(obj, list) else obj[part]
    key = int(last) if isinstance(obj, list) else last
    assert isinstance(obj, list) or key not in obj or obj[key] != v["value"]
    obj[key] = clone(v["value"])
    try:
        if page:
            validate_page(data, apps[t[:-5]])
        else:
            validate_call(data)
    except Invalid as exc:
        stage = exc.stage
        detail = str(exc)[:125]
    else:
        assert not page
        g = Gateway()
        original = seed(g)
        with patch.object(g.engine, "call", wraps=g.engine.call) as invoke:
            expected = {
                "cross-app": (404, "installation-not-found"),
                "old-delivery": (409, "app-revision-mismatch"),
                "old-revision": (409, "revision-conflict"),
                "duplicate-item": (422, "validation-error"),
            }
            detail = fails(lambda: post(g, data), *expected[v["id"]])
            stage = "business" if invoke.called else "gateway"
        assert post(g, req("report.load"))[1]["report"] == original
    assert stage == v["reject_at"], (v["id"], stage)
    note(
        "rejections",
        v,
        "verified",
        detail if detail.startswith(stage + ":") else stage + ": " + detail,
        stage=stage,
    )


def access(v):
    k, op, perms, ctx, expected = (v[n] for n in ("id", "operation", "grants", "context", "expect"))
    assert isinstance(ctx, dict) and len(set(perms)) == len(perms)
    assert set(perms) <= {
        "records.read",
        "model.invoke",
        "background.run",
        "data.egress",
        "raw_data.read_content",
        "raw_data.read_metadata",
    }
    assert expected in {
        "allow",
        "deny",
        "replay",
        "unavailable",
        "discard",
        "app-revision-mismatch",
        "installation-not-found",
        "request-id-conflict",
    }
    unsupported = {
        "read_records": "无真实记录读取 API / 运行实例上下文",
        "download": "无原始文件读取与跨账号授权 API",
        "list_metadata": "无原始数据元信息读取 API",
        "scheduled_generate": "无定时调度或后台资格签发",
        "next_read": "无交互会话、手动任务凭证及下一次读取调用",
        "task_input": "无处理器任务输入资格签发",
        "forward_context": "无 UserContext 与委托接口",
    }
    if op in unsupported:
        note("access", v, "static_only", "规则字段及权限名检查", [unsupported[op]])
        return
    g = Gateway()
    action = None
    if op == "save":
        assert not perms
        first = seed(g)
        r = req("report.save")
        if not ctx.get("delivery_matches", True):
            control(g, "upgrade")
            action = "app-revision-mismatch"
            proof = fails(lambda: post(g, r), 409, action)
        elif not ctx.get("installation_matches", True):
            r["installation_id"] = new_id()
            action = "installation-not-found"
            proof = fails(lambda: post(g, r), 404, action)
        else:
            code, saved = post(g, r)
            assert code == 200 and saved["revision"] != first["revision"]
            action = "allow"
            proof = "200 save，未授额外权限"
            if ctx.get("dedup_hit"):
                if ctx.get("arguments_changed"):
                    edited = clone(r)
                    edited["arguments"]["items"][0]["content"] = "合成差异"
                    action = "request-id-conflict"
                    proof = fails(lambda: post(g, edited), 409, action)
                else:
                    assert ctx["stale_revision"] and post(g, r) == (code, saved)
                    action = "replay"
                    proof = "旧基准同请求，返回首次响应"
                assert post(g, req("report.load"))[1]["report"] == saved
    elif op == "set_access":
        assert ctx["status"] == 422 and not ctx["granted_scope_ids"]
        entry = g.accounts["alpha"][apps["report"]["installation_id"]]
        before = clone(entry)
        proof = fails(lambda: grant(g, perms, ctx["granted_scope_ids"]), 422, "validation-error")
        assert entry == before
        action = "deny"
    elif op == "online_generate":
        r = req("report.generate", id=None, base_revision=None)
        scopes = (
            calls["report.generate"]["precondition"]["granted_scope_ids"]
            if "data.egress" in perms
            else []
        )
        assert grant(g, perms, scopes)[0] == 200
        if k == "bad-target-expired":
            assert (
                ctx["previously_admitted"] and ctx["status"] == 403 and not ctx["target_approved"]
            )
            # Only the in-memory driver can retire a deployment scope. Keep the old grant.
            entry = g.accounts["alpha"][r["installation_id"]]
            assert scopes and entry["granted_scope_ids"] == scopes
            entry["egress_scopes"] = []
        if ctx.get("target_approved"):
            assert post(g, r) == (202, {"status": "running"})
            assert post(g, req("report.load"))[1]["generation"]["status"] == "running"
            action = "allow"
            proof = "202 running；未要求 background.run"
        else:
            with patch.object(g.engine, "call", wraps=g.engine.call) as invoke:
                proof = fails(lambda: post(g, r), 403, "permission-denied")
                invoke.assert_not_called()
            action = "deny"
    elif op == "generation_commit":
        # These two cases are explicitly about final eligibility, not admission.
        scopes = calls["report.generate"]["precondition"]["granted_scope_ids"]
        grant(g, perms, scopes)

        def load():
            return post(g, req("report.load"))[1]

        assert load()["report"] is None
        assert post(g, req("report.generate", id=None, base_revision=None))[0] == 202
        old = load()["generation"]["task_id"]
        current = seed(g)
        if "delete" in ctx["history"]:
            assert post(g, req("report.delete", base_revision=current["revision"])) == (
                200,
                {"deleted": True},
            )
            before = load()
            assert before["report"] is None
        else:
            assert "accept B" in ctx["history"]
            assert (
                post(
                    g,
                    req("report.generate", request_id=new_id(), base_revision=current["revision"]),
                )[0]
                == 202
            )
            before = load()
            assert before["generation"]["task_id"] != old
        assert control(g, "finish", date=DAY, task_id=old) == (200, before)
        assert load() == before and not ctx["write_token_valid"]
        action = "discard"
        proof = " → ".join(ctx["history"]) + "；原任务完成前后对象和新任务状态完全相同"
    elif op == "load" and ctx["other_provider_ready"]:
        # Install a second synthetic ready provider with the same method export.
        another = clone(apps["report"])
        another["installation_id"] = new_id()
        g.accounts["alpha"][another["installation_id"]] = another
        control(g, "offline")
        r = req("report.load")
        assert post(g, r | {"installation_id": another["installation_id"]})[0] == 200
        proof = "同服务另一安装可读；原安装 " + fails(
            lambda: post(g, r), 503, "service-unavailable"
        )
        action = "unavailable"
    else:
        raise AssertionError(v)
    assert expected == action, (k, expected, action)
    note("access", v, "verified", proof, observed=action)


def markdown(v):
    assert set(v) == {"id", "source", "expect"} and v["expect"]["type"] == "document"

    def tree(node):
        t = node["type"]
        if t in ("text", "code", "code_block", "literal_block"):
            assert set(node) == {"type", "value"} and isinstance(node["value"], str)
        elif t in ("soft_break", "hard_break", "thematic_break"):
            assert set(node) == {"type"}
        else:
            assert t in (
                "document",
                "blockquote",
                "item",
                "paragraph",
                "heading",
                "bullet_list",
                "ordered_list",
                "emphasis",
                "strong",
                "link",
            )
            extra = {"heading": "level", "ordered_list": "start", "link": "target"}.get(t)
            assert set(node) == ({"type", "children", extra} if extra else {"type", "children"})
            if t == "link":
                assert node["target"].lower().startswith("https://")
            if t == "heading":
                assert node["level"] in range(1, 7)
            assert isinstance(node["children"], list)
            for kid in node["children"]:
                tree(kid)

    tree(v["expect"])
    g = Gateway()
    e = Editor(apps["report"], pages["report"], DAY)
    seq, load = e.begin_read()
    e.receive(seq, post(g, load)[1])
    body = v["source"]
    assert isinstance(body, str)
    raw = {e.key: new_id(), "title": "合成标题", "content": body}
    e.edit().append(raw)
    assert e.snapshot()["draft"]["list"][0]["content"] == body
    gaps = ["未运行 CommonMark 解析及语义树比对", "未运行真实端编辑/预览与外链副作用测试"]
    if len(body) > 8192:
        assert not e.allowed("save")
        assert fails(
            lambda: post(g, req("report.save", items=[raw], base_revision=None)),
            422,
            "validation-error",
        )
        proof = f"预期树形状通过；{len(body)} 码点保留于草稿，超业务上限，Editor 禁存且 Engine 422"
        gaps.append("需独立 Markdown 测试壳做长文回传，非应用可提交样例")
    else:
        sent = e.request("save")
        assert sent["arguments"]["items"][0]["content"] == body
        e.ack(sent, post(g, sent)[1])
        seq, load = e.begin_read()
        e.receive(seq, post(g, load)[1])
        assert e.loaded[e.doc][e.field][0]["content"] == body
        e.edit()[0]["title"] = "只改标题"
        sent = e.request("save")
        e.ack(sent, post(g, sent)[1])
        assert post(g, load)[1][e.doc][e.field][0]["content"] == body
        proof = f"预期树形状通过；{len(body)} 码点经编辑器/网关新建、改标题、重读保真"
    note("markdown", v, "partial", proof, gaps, codepoints=len(body))


def interaction(v):
    page, initial, steps, expect = v["page"], v["initial"], v["steps"], v["expect"]
    spec = pages[page]
    module = apps[page]
    g = Gateway()
    refs[page + ".page"] += 1

    def lookup(ref):
        assert ref.startswith(page + ".") and ref in calls
        refs[ref] += 1
        return clone(calls[ref])

    for k in ("loaded", "draft_from", "grants_from"):
        if k in initial:
            lookup(initial[k])
    for st in steps:
        for k in ("expect_call", "reply"):
            if k in st:
                lookup(st[k])
        if "allocate_id" in st:
            assert UUID(st["allocate_id"]).version == 7
    sent = []
    observed = {}
    gaps = []
    evidence = []
    ignored = []
    tags = {}
    writes = []
    commits = 0
    if "capabilities" in initial:
        assert steps == [{"do": "open"}]
        with patch.object(g, "dispatch", wraps=g.dispatch) as dispatch:
            rejects(
                lambda: select_variant(module, "desktop", set(initial["capabilities"])),
                "unsupported capability",
            )
            rejects(
                lambda: Editor(module, spec, DAY, capabilities=initial["capabilities"]),
                "unsupported capability",
            )
            assert dispatch.call_count == 0
            assert expect == {"error": "unsupported_capability", "calls": 0}
        note("interactions", v, "verified", "select_variant 与 Editor 拒绝缺失能力，0 业务调用")
        return
    day = initial["date"]

    def fresh(**kw):
        return Editor(module, spec, day, **kw)

    e = fresh()
    if "loaded" in initial:
        start = clone(calls[initial["loaded"]]["response"])
        seed(g, page)
    else:
        start = clone(initial.get("loaded_value"))
    if "grants_from" in initial:
        pre = calls[initial["grants_from"]]["precondition"]
        grant(g, pre["granted_permissions"], pre["granted_scope_ids"])
    if initial.get("running"):
        start["generation"] = {"status": "running"}
    if start is not None:
        assert e.receive(e.begin_read()[0], start)
    if expect.get("read_only"):
        assert steps == [{"do": "edit"}] and e.read_only and e.loaded == start
        assert expect["show_known_fields"] and expect["writes"] == 0
        known = calls[page + ".load"]["response"][e.doc][e.field]
        assert all(
            row.items() <= actual.items()
            for row, actual in zip(known, e.loaded[e.doc][e.field], strict=True)
        )
        rejects(e.edit, "load first")
        for slot in spec["calls"].keys() - {"load", "index"}:
            rejects(lambda: e.request(slot, confirmed=True), "operation unavailable")
        assert e.draft is None and e.pending is None
        note("interactions", v, "verified", "保留完整响应和已知字段，只读且无法构造写请求")
        return
    if "draft_from" in initial:
        a = calls[initial["draft_from"]]["request"]["arguments"]
        e.edit()[:] = clone(a[e.field])
        assert (
            e.draft["base_revision"] == a["base_revision"]
            and e.draft["id"] == a["id"]
            and e.dirty == initial["dirty"]
        )
    saved = None
    last_req = None
    deferred = None
    seq = None
    save_result = None
    requery = False

    def slot_request(slot, st, confirmed=False):
        expected = (
            clone(calls[st["expect_call"]]["request"])
            if "expect_call" in st
            else req(page + "." + slot)
        )
        if "expect_arguments" in st:
            expected["arguments"] = st["expect_arguments"]
        with patch("ui.bindings.new_id", return_value=expected["arguments"].get("request_id")):
            r = e.request(slot, confirmed=confirmed)
        validate_call(r)
        assert expected == r, (v["id"], expected, r)
        return r

    for st in steps:
        action = st.get("do")
        if action == "edit":
            with patch("ui.bindings.new_id", return_value=st.get("allocate_id")):
                e.edit()
        elif action in ("add", "input", "move", "move_up", "remove", "undo"):
            items = e.draft["list"]

            def idx(key):
                return next(i for i, x in enumerate(items) if x[e.key] == key)

            if action == "add":
                assert "add" in e.layout["operations"]
                items.append(
                    {
                        e.key: st["allocate_id"],
                        **{f["bind"].split(".")[-1]: "" for f in e.layout["edit"]},
                    }
                )
            elif action == "input":
                row = items[idx(st["id"])]
                assert st["field"] in row and st["field"] != e.key
                row[st["field"]] = st["value"]
            elif action in ("move", "move_up"):
                assert "move" in e.layout["operations"]
                i = idx(st["id"])
                thing = items.pop(i)
                items.insert(idx(st["before"]) if "before" in st else i - 1, thing)
            elif action == "remove":
                assert "remove" in e.layout["operations"]
                pos = idx(st["id"])
                removed = (pos, items.pop(pos))
                assert e.dirty
            else:
                items.insert(*removed)
                assert items == e.original
        elif action == "save":
            last_req = slot_request("save", st)
            writes.append(last_req)
            sent.append(last_req)
            assert e.pending == last_req
            if any(s.get("problem", {}).get("status") == 409 for s in steps):
                competing = clone(last_req)
                competing["arguments"]["request_id"] = new_id()
                competing["arguments"][e.field] = []
                assert post(g, competing)[0] == 200
                evidence.append(fails(lambda: post(g, last_req), 409, "revision-conflict"))
            elif not any(s.get("do") in ["timeout", "save_again_while_pending"] for s in steps):
                # Normalise only the opaque response revision, never business fields.
                with patch(
                    "ui.engine.secrets.token_hex", return_value=expect["revision"]
                ) as allocate:
                    save_result = post(g, last_req)
                    commits += allocate.call_count
        elif action == "save_again_while_pending":
            rejects(lambda: e.request("save"), "operation unavailable")
            assert not e.allowed("save")
        elif action in ("delete", "generate"):
            rejects(lambda: e.request(action), "confirmation required")
            observed["confirmation"] = True
            deferred = action
        elif action == "decline_confirmation":
            assert deferred == "delete"
            deferred = None
        elif action == "confirm":
            last_req = slot_request(deferred, st, True)
            sent.append(last_req)
            writes.append(last_req)
            save_result = post(g, last_req)
            evidence.append("实际 " + deferred + " " + str(save_result[0]))
        elif action == "response_lost_after_commit":
            assert save_result[0] == 200
            e.rejected(last_req, "timeout")
            assert e.pending == last_req
        elif action == "retry":
            assert st["within_window"] and e.pending == calls[st["expect_call"]]["request"]
            retry = clone(e.pending)
            sent.append(retry)
            writes.append(retry)
            with patch(
                "ui.engine.secrets.token_hex", side_effect=AssertionError("duplicate commit")
            ):
                assert post(g, retry) == save_result
            observed["same_request"] = writes[0] == writes[1]
        elif action in ("load", "refresh", "switch_date", "reopen_same_identity"):
            if action == "switch_date":
                e.select_day(st["date"])
            if action == "reopen_same_identity":
                e = fresh()
            seq, r = e.begin_read()
            validate_call(r)
            sent.append(r)
            if "expect_call" in st:
                assert r == calls[st["expect_call"]]["request"]
            if "expect_arguments" in st:
                assert r["arguments"] == st["expect_arguments"]
            if "tag" in st:
                tags[st["tag"]] = seq
        elif action == "refresh_index":
            sent.append(slot_request("index", st))
            gaps.append("参考编辑器未实现标记失败后的 marks_unknown 呈现")
        elif action == "save_offline":
            assert e.dirty and e.pending is None
            gaps.append("离线事件仅在内存适配器中抑制写入")
        elif action == "persist_ok":
            saved = json.loads(json.dumps(e.snapshot()))
            gaps.append("仅 JSON 快照重建，无受保护落盘和真实进程终止")
        elif action == "os_kill":
            e.invalidate()
            e = None
        elif action == "new_delivery":
            frozen = e.snapshot()
            e.invalidate()
            assert e.frozen and e.loaded is None
            newer = Editor(module | {"app_revision": st["app_revision"]}, spec, day)
            newer.receive(newer.begin_read()[0], start)
            rejects(lambda: newer.restore(frozen), "cannot restore")
            observed["freeze_old"] = e.frozen
            gaps.append("未实现授权后只读复制旧草稿")
        elif action == "change_user":
            saved = e.snapshot()
            oldseq = e.seq
            e.invalidate()
            other = fresh(account=("mock", st["user"]))
            other.receive(other.begin_read()[0], {other.doc: None})
            rejects(lambda: other.restore(saved), "cannot restore")
            observed["restore_old_draft"] = other.draft is not None
        elif action == "timeout":
            e.rejected(last_req, "timeout")
            saved = json.loads(json.dumps(e.snapshot()))
        elif action == "reopen_after_window":
            e = fresh()
            readseq, r = e.begin_read()
            e.receive(readseq, post(g, r)[1])
            e.restore(saved)
            observed["keep_snapshot"] = e.pending == last_req
            gaps.append("重开重查由适配器触发，客户端窗口计时及过期重试抑制未实现")
        elif action is not None:
            raise AssertionError(action)
        elif "problem" in st:
            code = st["problem"]["type"].split("/")[-1]
            if code == "revision-conflict":
                e.rejected(last_req, code)
                assert e.pending is None
            elif code == "module-disabled":
                grant(g, [], enabled=False)
                evidence.append(fails(lambda: post(g, sent[-1]), 403, code))
                e.invalidate()
                rejects(lambda: e.request("load"), "view unavailable")
                observed.update(show_old_data=e.loaded is not None, stop_calls=e.frozen)
                gaps.append("失效由测试适配器触发；未验证真实界面不显示空状态")
            elif code == "service-unavailable":
                control(g, "offline")
                assert fails(lambda: post(g, sent[-1]), 503, code)
                observed["clear_document"] = e.loaded is None
            else:
                raise AssertionError(code)
        else:
            response = (
                calls[st["reply"]]
                if "reply" in st
                else {"response": st["body"], "status": st["status"]}
            )
            value = response["response"]
            if "from_user" in st:
                assert not e.receive(oldseq, value)
                observed["show_old_data"] = e.loaded is not None
                continue
            if (
                st.get("reply", "").endswith((".save", ".delete", ".generate"))
                or "revision" in value
            ):
                assert save_result[0] == response["status"]

                def scrub(d):
                    return {k: v for k, v in d.items() if k not in ("updated_at", "created_at")}

                assert scrub(save_result[1]) == scrub(value)
                if "revision" in value:
                    e.ack(last_req, save_result[1])
                    q, r = e.begin_read()
                    e.receive(q, post(g, r)[1])
                    evidence.append("实际保存与重读；固定修订、忽略服务器生成时间")
                elif value.get("deleted"):
                    q, r = e.begin_read()
                    e.receive(q, post(g, r)[1])
                    requery = e.loaded[e.doc] is None
                    gaps.append("删除后重查由测试驱动触发，不验证客户端自动调度")
            else:
                if value.get("generation", {}).get("status") == "failed":
                    task = post(g, req(page + ".load"))[1]["generation"]["task_id"]
                    failed = control(g, "fail", task_id=task, date=day)[1]
                    assert (
                        failed["generation"] == value["generation"]
                        and failed[e.doc]["revision"] == value[e.doc]["revision"]
                    )
                accepted = e.receive(tags[st["tag"]] if "tag" in st else seq, value)
                if not accepted:
                    ignored.append(st["tag"])
                if saved is not None:
                    e.restore(saved)
    observed.update(
        date=e.day,
        writes=len(writes),
        commits=commits,
        saving=e.pending is not None,
        ignored=ignored,
        dirty=e.dirty,
        conflict=e.conflict,
        draft=e.draft,
    )
    if e.loaded is not None:
        obj = e.loaded[e.doc]
        observed["exists"] = obj is not None
        observed.update(
            running=e.loaded.get("generation", {}).get("status") == "running",
            allow_edit=e.allowed("edit"),
            allow_delete=e.allowed("delete"),
            allow_generate=e.allowed("generate"),
        )
        if obj:
            observed["revision"] = obj["revision"]
        if e.draft is not None or obj is not None:
            observed["order"] = [
                x[e.key] for x in (e.draft["list"] if e.draft is not None else obj[e.field])
            ]
    if e.draft is not None:
        observed["draft_base"] = e.draft["base_revision"]
        observed["draft_text"] = e.draft["list"][0][e.layout["edit"][1]["bind"].split(".")[-1]]
    observed["automatic_resubmits"] = max(0, len(writes) - 1)
    if requery:
        observed["requery"] = True
    if "keyboard_or_menu_reachable" in expect:
        gaps.append("320pt / 双倍字号与键盘或菜单可达性须真实界面")
    if "show_report" in expect:
        gaps.append("已验证数据及动作门槛；未验证视觉呈现或前台刷新调度")
    seen = {key: observed[key] for key in expect if key in observed}
    missing = set(expect) - set(seen)
    assert not missing or gaps, (v["id"], missing)
    assert seen and all(x == expect[key] for key, x in seen.items()), (v["id"], seen, expect)
    evidence.append("已核对：" + ", ".join(seen))
    if missing:
        gaps.append("未独立验证：" + ", ".join(sorted(missing)))
    note(
        "interactions",
        v,
        "partial" if gaps else "verified",
        "；".join(evidence),
        gaps,
        checked=list(seen),
        unchecked=sorted(missing),
    )


def probes():
    """Pending-write protection in addition to the two read-only cases."""
    for name in pages:
        view = Editor(apps[name], pages[name], DAY)
        seq, r = view.begin_read()
        assert r == req(name + ".load")
        assert view.request("index") == req(name + ".index")
        original = calls[name + ".load"]["response"]
        assert view.receive(seq, original)
        view.edit().reverse()
        request = view.request("save")
        draft = clone(view.draft)
        payload = clone(original)
        payload[view.doc][view.field][0]["synthetic_extension"] = "v2"
        assert view.receive(view.seq, payload) and view.read_only
        rejects(view.retry_save, "retry unavailable")
        assert view.pending == request and view.draft == draft
        assert view.receive(view.seq, original) and view.retry_save() == request
        g = Gateway()
        seed(g, name)
        loaded = post(g, req(name + ".load"))[1]
        assert post(g, req(name + ".index")) == (200, calls[name + ".index"]["response"])
        assert post(g, req(name + ".delete")) == (200, {"deleted": True})
        assert post(g, req(name + ".load"))[1][view.doc] is None
        assert all(v == [] for v in post(g, req(name + ".index"))[1].values())
        assert loaded[view.doc] is not None
    return {
        "pending_preserved_and_retry_blocked_while_read_only": True,
        "both_apps_index_delete_reread": True,
        "unreferenced_examples": sorted(set(calls) - set(refs)),
    }


def main():
    funcs = {
        "rejections": rejection,
        "access": access,
        "interactions": interaction,
        "markdown": markdown,
    }
    for name, rows in groups.items():
        for case in rows:
            try:
                funcs[name](case)
            except Exception as exc:
                raise SystemExit(f"failed {name}/{case['id']}: {type(exc).__name__}") from None
    assert [r["id"] for r in ledger] == ids
    assert set(refs) <= set(calls) | {"report.page", "rehearsal.page"}
    extra = probes()
    summary = {k: dict(Counter(e["status"] for e in ledger if e["group"] == k)) for k in groups}
    stages = dict(Counter(e["stage"] for e in ledger if e["group"] == "rejections"))
    data = {
        "commit": COMMIT,
        "cases": len(ledger),
        "unique_ids": len(set(ids)),
        "summary": summary,
        "rejection_stages": stages,
        "referenced_ids": dict(refs),
        "case_sha256": {
            k: sha256((UI / "cases" / (k + ".json")).read_bytes()).hexdigest() for k in groups
        },
        "vectors": ledger,
    }
    data["extra_checks_not_counted"] = extra
    data["totals"] = dict(Counter(row["status"] for row in ledger))
    print(
        json.dumps(
            {k: data[k] for k in ["cases", "totals", "summary", "rejection_stages"]},
            ensure_ascii=False,
        )
    )
    (OUT / "vectors.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    text = [
        "# Preview 0.2 · 离线向量核验",
        "",
        f"基线：`{COMMIT[:7]}`。在实验根目录运行 `python3 -I -B -S tests/vectors.py`。脚本仅调用上游 Python 内存 Editor / Gateway / Engine、静态校验器和公开合成样例；禁用网络和子进程，不运行官方 check。",
        "",
        f"{len(ids)} 个向量 ID 全局唯一；逐项核对引用、目标、预期或状态。**不等于系统测试全部通过。** verified 为在本次适配器范围内重演并满足向量断言；partial 有额外断言或设备交互未测；static_only 仅核对规则字段和权限名。表中所有结果均非生产鉴权、真实设备、渲染器或系统存储验收。",
        "",
        "| 分类 | 总数 | verified | partial | static_only |",
        "|---|---:|---:|---:|---:|",
    ]
    for k, counts in summary.items():
        text.append(
            f"| {k} | {kind_sizes[k]} | {counts.get('verified', 0)} | {counts.get('partial', 0)} | {counts.get('static_only', 0)} |"
        )
    text += [
        "",
        "拒绝阶段："
        + str(stages)
        + "。每个拒绝向量独立构造，运行时先过结构校验，额外检查调用是否进入 Engine、对象未被错误写入。",
        "",
        "交互适配器注入固定 ID、业务修订和测试响应；使用真实内存业务写入、确认与重读核验保存和重试，不核对自动生成时间。UI 事件、撤销、排序由测试驱动重演，计数仅限本次无界面驱动；不等于 React / Flutter 已实现该行为。",
        "",
        "Markdown 仅验预期树形状、编辑器及服务源码保真，未做 CommonMark 解析和视觉/副作用验收。`long-unicode` 超过日报可保存字段上限，属于独立互操作向量。",
        "",
        "",
        "## 补充探针与反馈（不额外计数）",
        "",
        "1. 两应用出现未知条目字段时保留草稿和未决请求，禁止重试；恢复兼容响应后仍能取回原请求。",
        "2. 向量没有直接引用以下调用样本："
        + ", ".join(extra["unreferenced_examples"])
        + "。另已通过进程内网关核对两应用的月历、删除和重读（不代表用户界面自动刷新）。",
        "3. `bad-target-policy` 的策略缺少目标，返回 422；`bad-target-expired` 在模拟目录中撤下已获准的范围，新生成请求在转发前返回 403。",
        "",
        "## 向量明细",
        "",
        "| 组 | ID | 结果 | 核验内容 | 未覆盖 |",
        "|---|---|---|---|---|",
    ]
    for entry in ledger:
        text.append(
            "| "
            + " | ".join(
                str(x).replace("|", "\\|").replace("\n", " ")
                for x in [
                    entry["group"],
                    entry["id"],
                    entry["status"],
                    entry["evidence"],
                    "；".join(entry["missing"]) or "—",
                ]
            )
            + " |"
        )
    (OUT / "vectors.md").write_text("\n".join(text) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
