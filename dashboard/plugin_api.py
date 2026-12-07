"""Backend routes for prompt-enhancer (mounted at /api/plugins/prompt-enhancer/).

Two jobs:

1. Model choice: write the user's pick into ``auxiliary.prompt_repair`` and
   ``auxiliary.prompt_enhancement`` so BOTH steps of the button use it. Hermes
   reads that block on every one-shot, so the change is effective immediately —
   no gateway restart, no plugin reload, and it survives Hermes updates because
   it is the user's own config file.

   GET  /model  → { ok, tasks: {prompt_repair: {provider, model}, prompt_enhancement: {...}}, main: {provider, model} }
   POST /model  → {provider, model} pins both tasks; {"clear": true} removes the pin.

2. The ``POST /enhance`` HTTP door (merged from prompt-enhance-cmd): the slash
   command needs a chat session and a typed prefix; a phone has neither to
   spare. An iOS Shortcut (share sheet, Action Button, Home Screen icon) posts
   the draft as a plain body and gets the enhanced text back.

   GET  /ping    → cheap liveness probe for a Shortcut's first setup run
   POST /enhance → {"text": "...", "mode": "both"|"fix"|"raw"} → {ok, text, ...}

Both door routes sit behind `/api/`, so auth is the gateway's own (dashboard
sign-in / session token) like every other ``/api/plugins/*`` route. Only the
model routes touch config.

Deliberately small: no paths, no provider checks. The model names come straight
from the model catalog the desktop already shows. The prompt templates live in
the plugin's ``__init__.py`` (one source of truth for both halves); this module
loads that file rather than restating the prompts.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, HTTPException

router = APIRouter()

TASKS = ("prompt_repair", "prompt_enhancement")


def _config_path():
    from hermes_cli.config import get_config_path

    return get_config_path()


def _write(key_path: str, value: Any) -> None:
    from hermes_cli.config_backend import write_config_key

    write_config_key(_config_path(), key_path, value)


def _load_config() -> dict[str, Any]:
    from hermes_cli.config import load_config_readonly

    config = load_config_readonly()
    return config if isinstance(config, dict) else {}


def _clean_slot_value(value: Any) -> str:
    text = str(value or "").strip()
    return "" if text.lower() == "auto" else text


def _read_main_model(config: dict[str, Any] | None = None) -> dict[str, str]:
    cfg = _load_config() if config is None else config
    model_cfg = cfg.get("model") if isinstance(cfg, dict) else None
    if isinstance(model_cfg, dict):
        return {
            "provider": _clean_slot_value(model_cfg.get("provider")),
            "model": _clean_slot_value(model_cfg.get("default")),
        }
    if isinstance(model_cfg, str):
        return {"provider": "", "model": _clean_slot_value(model_cfg)}
    return {"provider": "", "model": ""}


def _read_tasks(config: dict[str, Any] | None = None) -> dict[str, dict[str, str]]:
    cfg = _load_config() if config is None else config
    aux = cfg.get("auxiliary") if isinstance(cfg, dict) else None
    aux = aux if isinstance(aux, dict) else {}
    tasks: dict[str, dict[str, str]] = {}
    for task in TASKS:
        block = aux.get(task)
        block = block if isinstance(block, dict) else {}
        tasks[task] = {
            "provider": _clean_slot_value(block.get("provider")),
            "model": _clean_slot_value(block.get("model")),
        }
    return tasks


def _read_model_state() -> tuple[dict[str, dict[str, str]], dict[str, str]]:
    cfg = _load_config()
    return _read_tasks(cfg), _read_main_model(cfg)


@router.get("/model")
def read_model() -> dict:
    tasks, main = _read_model_state()
    return {"ok": True, "tasks": tasks, "main": main}


@router.post("/model")
def set_model(payload: dict = Body(default_factory=dict)) -> dict:
    clear = bool(payload.get("clear"))
    provider = str(payload.get("provider") or "").strip()
    model = str(payload.get("model") or "").strip()
    if not clear and (not provider or not model):
        raise HTTPException(status_code=400, detail="provider and model are required")

    for task in TASKS:
        prefix = f"auxiliary.{task}"
        if clear:
            # None unsets the key; empty blocks are harmless and stay parseable.
            _write(f"{prefix}.provider", None)
            _write(f"{prefix}.model", None)
        else:
            _write(f"{prefix}.provider", provider)
            _write(f"{prefix}.model", model)

    tasks, main = _read_model_state()
    return {"ok": True, "cleared": clear, "tasks": tasks, "main": main}


# ── POST /enhance HTTP door (merged from prompt-enhance-cmd) ────────────────

import importlib.util  # noqa: E402
from pathlib import Path  # noqa: E402
from pydantic import BaseModel  # noqa: E402

_MODES = {"both", "fix", "raw"}


def _core():
    """The plugin's own module, loaded once: its templates, guards and two calls.

    Prefers the REGISTERED instance from this process (``hermes_plugins.*.prompt_enhancer``;
    its ``_LLM`` door is wired by ``register()``) — a fresh load here would run without
    ``register()`` and lose the LLM door. Fresh load is the fallback (tests, standalone).
    Deliberately NOT cached: caching would freeze the pre-registration fallback and
    outlive plugin reloads; the registered-instance scan is a cheap sys.modules walk.
    """
    import sys

    for name, module in list(sys.modules.items()):
        if (name.startswith("hermes_plugins.") and name.rpartition(".")[2] == "prompt_enhancer"
                and getattr(module, "_LLM", None) is not None):
            return module
    path = Path(__file__).resolve().parent.parent / "__init__.py"
    spec = importlib.util.spec_from_file_location("prompt_enhancer_core", path)
    if spec is None or spec.loader is None:  # pragma: no cover - a broken install
        raise HTTPException(status_code=500, detail="plugin module not loadable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class EnhanceBody(BaseModel):
    text: str = ""
    mode: str = "both"


@router.get("/ping")
def ping() -> dict:
    """Cheap liveness probe for a Shortcut's first setup run: no model call."""
    return {"ok": True, "plugin": "prompt-enhancer", "modes": sorted(_MODES)}


@router.post("/enhance")
def enhance(payload: EnhanceBody) -> dict:
    core = _core()
    text = (payload.text or "").strip()
    mode = (payload.mode or "both").strip().lower()
    if mode not in _MODES:
        raise HTTPException(status_code=400, detail=f"mode must be one of {sorted(_MODES)}")
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    if len(text) > core.MAX_INPUT_CHARS:
        raise HTTPException(status_code=413, detail=f"draft longer than {core.MAX_INPUT_CHARS} chars")

    try:
        text = core.run_pipeline(text, mode)
    except Exception as exc:  # noqa: BLE001 — the phone needs a reason it can show
        detail = core._format_error_detail(exc) if hasattr(core, "_format_error_detail") else f"{type(exc).__name__}: {exc}"
        raise HTTPException(status_code=502, detail=detail) from exc

    return {"ok": True, "mode": mode, "text": text, "chars": len(text)}
