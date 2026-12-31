"""后端半边的行为测试（写 config.yaml 的那 40 行）。

跑法（要 Hermes 自带的 venv，里面有 fastapi / yaml；PYTHONPATH 指向
hermes-agent 仓根——`hermes_yaml` 在那里，venv 里没装）：
    PYTHONPATH=~/.hermes/hermes-agent ~/.hermes/hermes-agent/venv/bin/python3 tests/backend.test.py

不碰真实配置：把 `_config_path` 指到一个临时文件，只验证「写进去的键对不对」。
读取用的 `load_config_readonly()` 属于 Hermes 内部缓存，这里替换成直接解析临时
文件，测的是本插件自己的写入逻辑。
"""

from __future__ import annotations

import importlib.util
import tempfile
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("pe_plugin_api", ROOT / "dashboard" / "plugin_api.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)

results = []


def check(name, fn):
    try:
        fn()
        results.append((name, "PASS", ""))
    except AssertionError as exc:
        results.append((name, "FAIL", str(exc)))
    except Exception as exc:  # noqa: BLE001 — surface the real error in the report
        results.append((name, "FAIL", f"{type(exc).__name__}: {exc}"))


def repo():
    tmp = Path(tempfile.mkdtemp(prefix="pe-api-")) / "config.yaml"
    tmp.write_text("model:\n  default: demo/main-model\n  provider: demo-gateway\n", encoding="utf-8")
    api._config_path = lambda: tmp
    api._load_config = lambda: yaml.safe_load(tmp.read_text(encoding="utf-8")) or {}
    return tmp


def _tasks_from(path: Path):
    cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    aux = cfg.get("auxiliary") or {}
    out = {}
    for task in api.TASKS:
        block = aux.get(task) or {}
        out[task] = {"provider": block.get("provider") or "", "model": block.get("model") or ""}
    return out


def test_writes_both_tasks():
    path = repo()
    api.set_model({"provider": "demo-gateway", "model": "m1"})
    cfg = yaml.safe_load(path.read_text(encoding="utf-8"))
    for task in ("prompt_repair", "prompt_enhancement"):
        assert cfg["auxiliary"][task]["provider"] == "demo-gateway", f"{task} provider 未写入"
        assert cfg["auxiliary"][task]["model"] == "m1", f"{task} model 未写入"
    # 原有配置不受影响
    assert cfg["model"]["default"] == "demo/main-model"


def test_clear_removes_keys():
    path = repo()
    api.set_model({"provider": "demo-gateway", "model": "m1"})
    api.set_model({"clear": True})
    cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    aux = cfg.get("auxiliary") or {}
    for task in ("prompt_repair", "prompt_enhancement"):
        block = aux.get(task) or {}
        assert not block.get("provider"), f"{task} provider 未清除"
        assert not block.get("model"), f"{task} model 未清除"
    assert cfg["model"]["default"] == "demo/main-model", "clear 不得动主模型"


def test_rejects_half_a_pick():
    repo()
    for bad in ({"provider": "demo-gateway"}, {"model": "m1"}, {}):
        try:
            api.set_model(bad)
        except Exception as exc:  # HTTPException
            assert getattr(exc, "status_code", None) == 400, f"{bad} 应以 400 拒绝，实际 {exc!r}"
        else:
            raise AssertionError(f"{bad} 应当被拒绝")


def test_read_roundtrip():
    path = repo()
    api.set_model({"provider": "p", "model": "m"})
    payload = api.read_model()
    assert payload["tasks"]["prompt_enhancement"] == {"provider": "p", "model": "m"}
    assert payload["main"] == {"provider": "demo-gateway", "model": "demo/main-model"}
    # "auto" 哨兵应归一化为空串，不误判为自定义模型
    path.write_text(
        "model:\n  default: demo/main-model\n  provider: demo-gateway\n"
        "auxiliary:\n  prompt_repair:\n    provider: auto\n    model: auto\n",
        encoding="utf-8",
    )
    auto_payload = api.read_model()
    assert auto_payload["tasks"]["prompt_repair"] == {"provider": "", "model": ""}


def test_sdk_declarations():
    # 新版 Hermes 网关拒绝未注册的 task 名（unknown auxiliary task），两个槽位必须
    # 声明出来；/enhance 命令也要注册。声明走 hermes_sdk（catalog CI 只认这条）。
    from hermes_sdk.commands import AuxiliaryTask, SlashCommand

    backend = _backend_module()
    extensions = backend.plugin.extensions
    aux = {item.name: item for item in extensions if isinstance(item, AuxiliaryTask)}
    assert sorted(aux) == ["prompt_enhancement", "prompt_repair"]
    for item in aux.values():
        assert item.display_name.strip() and item.description.strip()
    commands = {item.name: item for item in extensions if isinstance(item, SlashCommand)}
    assert list(commands) == ["enhance"]
    assert commands["enhance"].args_hint == "<draft>"
    assert callable(backend.plugin.initializer)
    # legacy register(ctx) 会盖过 SDK 声明并被 CI 拒绝，不许残留
    assert not hasattr(backend, "register")


def test_setup_captures_and_releases_services():
    backend = _backend_module()
    sentinel_llm = object()

    class _Services:
        llm = sentinel_llm
        host_settings = None

    class _SetupCtx:
        services = _Services()

    cleanup = backend.plugin.initializer(_SetupCtx())
    assert backend._LLM is sentinel_llm and backend._SERVICES is _SetupCtx.services
    cleanup()
    assert backend._LLM is None and backend._SERVICES is None


def _backend_module():
    import importlib.util as _ilu
    _spec = _ilu.spec_from_file_location("pe_backend2", ROOT / "__init__.py")
    assert _spec is not None and _spec.loader is not None
    _mod = _ilu.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
    return _mod


def test_templates_mirror_desktop():
    # 模板曾经分散两个仓、靠手动拷贝（漂了没人知道）。合并后逐字节守护：
    # desktop/plugin.js 是源头，__init__.py 必须一字不差。
    import re as _re

    backend = _backend_module()
    js = (ROOT / "desktop" / "plugin.js").read_text(encoding="utf-8")
    for py_const, js_const in (("SYSTEM_TEMPLATE", "SYSTEM_TEMPLATE"), ("REPAIR_TEMPLATE", "REPAIR_TEMPLATE")):
        m = _re.search(rf"const {js_const} = `([^`]*)`", js)
        assert m, f"desktop/plugin.js 里找不到 {js_const}"
        assert getattr(backend, py_const) == m.group(1), f"{py_const} 与桌面版模板漂移了"


def _sdk_host(backend, responder, language=None):
    from hermes_sdk.testing import FakeLlm, FakeServices, TestHost

    class _HostSettings:
        def get(self, key):
            assert key == "display.language", key
            return language

    services = FakeServices(
        llm=FakeLlm(responder),
        host_settings=_HostSettings() if language else None,
    )
    return TestHost(backend.plugin, services=services)


def test_enhance_command_handler():
    # 走真 hermes_sdk 测试宿：setup → 声明绑定 → /enhance 命令，全程不碰真实配置。
    backend = _backend_module()
    calls = []

    def responder(messages, task, **_kw):
        calls.append(task)
        user = messages[-1]["content"]
        if task == "prompt_repair":
            return user  # 逐字返回 → 通过漂移护栏
        return f"处理后的文本（{len(user)} 字输入）"

    with _sdk_host(backend, responder, language="zh") as host:
        assert backend._LLM is not None  # setup 拿到了这个 profile 的 LLM 门
        # 空参 → 帮助（跟 host_settings 里的 display.language 走）
        assert host.run_command("enhance", "") == backend._ENHANCE_I18N["zh"]["enhance.help"]
        # both 模式：修复 + 改写，两次调用
        out = host.run_command("enhance", "帮我写一封邮件给老师请假")
        assert calls == ["prompt_repair", "prompt_enhancement"]
        assert "处理后的文本" in out
        # fix 模式：只修复，一次调用
        calls.clear()
        host.run_command("enhance", "fix 拼音错字测试")
        assert calls == ["prompt_repair"]
        # copy 模式：结果包代码围栏
        calls.clear()
        out = host.run_command("enhance", "copy 内容")
        assert out.startswith("```\n") and out.endswith("\n```")
        # 超长草稿：拒绝且不调用模型
        calls.clear()
        out = host.run_command("enhance", "x" * (backend.MAX_INPUT_CHARS + 1))
        assert "8001" in out and "8000" in out and calls == []


def test_enhance_command_falls_back_to_english():
    backend = _backend_module()

    def responder(messages, task, **_kw):
        return messages[-1]["content"]

    with _sdk_host(backend, responder, language=None) as host:
        # 没有 host_settings（或语言不在 zh 别名表）→ 英文基线
        assert host.run_command("enhance", "") == backend._ENHANCE_I18N["en"]["enhance.help"]


def test_core_prefers_registered_instance():
    # HTTP 门必须拿到 register() 里接好 ctx.llm 的那份实例——新鲜加载的模块
    # _LLM 是 None，POST /enhance 会 502（2.5.2 实际翻过的车）。
    import sys

    import importlib.util as _ilu
    api_spec = _ilu.spec_from_file_location("pe_plugin_api_core", ROOT / "dashboard" / "plugin_api.py")
    assert api_spec is not None and api_spec.loader is not None
    api_mod = _ilu.module_from_spec(api_spec)
    api_spec.loader.exec_module(api_mod)

    # 无已注册实例 → 回落新鲜加载（测试进程语义，_LLM 为 None 属预期）
    fresh = api_mod._core()
    assert getattr(fresh, "_LLM", "missing") is None

    # 注册过的实例在 sys.modules 里 → _core() 优先返回它
    registered = _backend_module()
    setattr(registered, "_LLM", object())
    sys.modules["hermes_plugins.prompt_enhancer"] = registered
    try:
        assert api_mod._core() is registered
    finally:
        del sys.modules["hermes_plugins.prompt_enhancer"]


def test_backend_cleanup_and_token_parity():
    backend = _backend_module()
    # 嵌套引号不误剥、围栏多块不误剥、增强前缀剥离
    assert backend._strip_wrapping_quotes("「方案A」优先于「方案B」") == "「方案A」优先于「方案B」"
    assert backend._strip_wrapping_quotes('"foo" vs "bar"') == '"foo" vs "bar"'
    assert backend._strip_wrapping_quotes("「整段包裹」") == "整段包裹"
    assert backend._clean_enhance("```\n改写后：帮我整理报告\n```") == "帮我整理报告"
    multi = "```py\nx=1\n```\n说明\n```py\ny=2\n```"
    assert backend._strip_fence(multi) == multi
    # 路径不误判为 /command，/planner 不蒙混 /plan
    assert backend._slash_references_of("/opt/demo/a.md 看这个") == []
    assert backend._slash_references_of("用 /content-drafting 写稿") == ["/content-drafting"]
    assert not backend._enhance_tokens_ok("/plan 做个方案", "/planner 做个方案")
    assert backend._enhance_tokens_ok("/plan 做个方案", "/plan 分步执行方案")
    # 含空格引号路径保真
    draft = '@file:"/opt/demo/my doc.md" 检查一下'
    assert backend._enhance_tokens_ok(draft, draft + "结果")
    assert not backend._enhance_tokens_ok(draft, "检查一下结果")
    # 输出上限与桌面一致
    assert backend._output_cap_for(50) == 400
    assert backend._output_cap_for(300) == 800
    assert backend._output_cap_for(2000) == 2200
    assert backend._output_cap_for(5000) == 3000


def test_backend_mask_repair_and_enhance_token_guard():
    backend = _backend_module()
    seen_inputs = []

    def fake_oneshot(instructions, user_input, task, max_tokens, temperature=0.3, *, services=None):
        seen_inputs.append((task, user_input, instructions))
        if task == "prompt_repair":
            assert "⟪REF_1⟫" in user_input and "@file:" not in user_input
            return user_input.replace("绘画", "会话")
        return '@file:"/a b/c.md" 请帮我检查这个会话的额度。'

    setattr(backend, "_oneshot", fake_oneshot)
    out = backend.run_pipeline('@file:"/a b/c.md" 帮我看下这个绘画的上下文额度', "both")
    assert out == '@file:"/a b/c.md" 请帮我检查这个会话的额度。'
    assert seen_inputs[1][1] == '@file:"/a b/c.md" 帮我看下这个会话的上下文额度'

    # enhance 阶段丢了引用标记 → 拒绝返回坏结果
    def drop_oneshot(instructions, user_input, task, max_tokens, temperature=0.3, *, services=None):
        return "请帮我检查这个会话的额度"

    setattr(backend, "_oneshot", drop_oneshot)
    try:
        backend._enhance('@file:a.md 帮我检查这个会话的额度')
    except RuntimeError as exc:
        assert "引用" in str(exc) or "reference" in str(exc).lower()
    else:
        raise AssertionError("丢引用 token 的增强结果应当被拒绝")


def test_backend_repair_degrade_and_quota_fail_fast():
    backend = _backend_module()
    calls = []

    # 非致命错误在 both 模式下静默降级，直接用原文跑 enhance
    def transient_fail(instructions, user_input, task, max_tokens, temperature=0.3, *, services=None):
        calls.append(task)
        if task == "prompt_repair":
            raise TimeoutError("repair timed out")
        return "增强后的最终结果"

    setattr(backend, "_oneshot", transient_fail)
    assert backend.run_pipeline("这是一段超过八个字的测试草稿", "both") == "增强后的最终结果"
    assert calls == ["prompt_repair", "prompt_enhancement"]

    # 硬配额耗尽在 step 1 即早停，不白跑 step 2
    calls.clear()
    quota_err = RuntimeError("Error code: 429 - {'error': {'code': 'insufficient_quota', 'message': 'Quota exhausted'}}")
    assert backend._is_hard_quota_or_fatal(quota_err)
    assert not backend._is_rate_limited(quota_err)
    assert backend._format_error_detail(quota_err) == "Quota exhausted"

    def quota_fail(instructions, user_input, task, max_tokens, temperature=0.3, *, services=None):
        calls.append(task)
        raise quota_err

    setattr(backend, "_oneshot", quota_fail)
    try:
        backend.run_pipeline("这是一段超过八个字的测试草稿", "both")
    except RuntimeError:
        pass
    else:
        raise AssertionError("硬配额耗尽应直接抛出")
    assert calls == ["prompt_repair"], f"硬配额应早停，实际调用了 {calls}"

    # 验证 _oneshot 本身对瞬时 429 重试、对硬配额不重试
    backend2 = _backend_module()
    attempts = []

    class _FakeRes:
        text = "ok"

    class _FakeLLM:
        def __init__(self, mode):
            self.mode = mode

        def complete(self, **_kw):
            attempts.append(self.mode)
            if self.mode == "transient" and len(attempts) == 1:
                raise RuntimeError("Error code: 429 rate limit")
            if self.mode == "quota":
                raise quota_err
            return _FakeRes()

    orig_sleep = backend2.time.sleep
    backend2.time.sleep = lambda _s: None
    try:
        backend2._LLM = _FakeLLM("transient")
        assert backend2._oneshot("sys", "usr", "prompt_enhancement", 2048) == "ok"
        assert len(attempts) == 2
        attempts.clear()
        backend2._LLM = _FakeLLM("quota")
        try:
            backend2._oneshot("sys", "usr", "prompt_enhancement", 2048)
        except RuntimeError:
            pass
        else:
            raise AssertionError("quota 错误应抛出")
        assert len(attempts) == 1
    finally:
        backend2.time.sleep = orig_sleep


for name, fn in [
    ("B1: 一次写入两个任务（修复 + 增强）", test_writes_both_tasks),
    ("B2: clear 只清辅助模型，不动主模型", test_clear_removes_keys),
    ("B3: 只有一半的请求被 400 拒绝", test_rejects_half_a_pick),
    ("B4: 读回与写入一致", test_read_roundtrip),
    ("B5: hermes_sdk 声明两个辅助任务槽位 + /enhance 命令", test_sdk_declarations),
    ("B5b: setup 接住 profile 服务并在卸载时释放", test_setup_captures_and_releases_services),
    ("B6: 提示词模板与桌面版逐字节一致", test_templates_mirror_desktop),
    ("B7: /enhance 命令处理器（SDK 宿主实跑：模式/上限/帮助）", test_enhance_command_handler),
    ("B7b: 无宿主语言设置时回落英文基线", test_enhance_command_falls_back_to_english),
    ("B8: HTTP 门优先取已注册实例（防 502）", test_core_prefers_registered_instance),
    ("B9: 前后端清洗/引号/路径/上限规则一致", test_backend_cleanup_and_token_parity),
    ("B10: 后端 @file 掩码修复 + enhance 丢 token 拦截", test_backend_mask_repair_and_enhance_token_guard),
    ("B11: 后端修复降级与硬配额早停", test_backend_repair_degrade_and_quota_fail_fast),
]:
    check(name, fn)

fail = 0
for name, status, detail in results:
    print(f"{'✅' if status == 'PASS' else '❌'} {name}  {detail}")
    if status != "PASS":
        fail += 1
print(f"\n{len(results) - fail}/{len(results)} passed")
raise SystemExit(1 if fail else 0)
