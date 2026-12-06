"""Per-turn selection of versioned prompts and skills for the v2.1 workspace."""


def apply_method(service, db, effective, method, *, tools=True):
    if method is None:
        return effective, None
    if not isinstance(method, dict) or set(method) - {'preset', 'capabilities'}:
        raise ValueError('请核对本轮提示词和能力选择。')
    preset = method.get('preset')
    capabilities = method.get('capabilities', [])
    if not isinstance(capabilities, list) or len(capabilities) > 30:
        raise ValueError('请选择本轮需要的能力，最多 30 项。')
    if preset is None and not capabilities:
        return effective, None
    if preset is not None:
        if not isinstance(preset, dict) or set(preset) != {'id', 'revision'}:
            raise ValueError('请选择准确的提示词版本。')
        snapshot = service.scenes.freeze_selection(db, preset, composer=capabilities, fixed=True)
    else:
        snapshot = service.scenes.freeze(db, None, composer=capabilities)
        service.scenes.check_fixed_snapshot(snapshot)
    if not tools and snapshot['mcp']:
        raise ValueError('请在 Work 中使用这项 MCP 能力。Chat 可选择提示词和 Skill。')
    return {**effective, 'composer_capabilities': capabilities}, preset
