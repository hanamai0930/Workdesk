"""Build fixed official-runtime launches without reading user credentials."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
import sys
import uuid

from .auth import inherit_account_proxy
from .providers import validate_binding
from .permissions import checked as checked_permission

PARTNERS = ("codex", "deepseek", "qwen", "claude", "grok", "gemini", "kimi", "glm")


@dataclass
class LaunchSpec:
    argv: list[str]
    env: dict[str, str]
    cwd: str
    protocol: str
    partner_id: str
    route: str
    mode: str
    source: str
    limitations: list[str] = field(default_factory=list)


def _text(value):
    return json.dumps(str(value), ensure_ascii=False)


def _write(path: Path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name("." + path.name + "." + uuid.uuid4().hex)
    temp.write_text(json.dumps(content, ensure_ascii=False, indent=2) if isinstance(content, dict) else content, encoding="utf-8")
    if os.name != "nt":
        temp.chmod(0o600)
    temp.replace(path)


def _environment(home: Path, entry: list[str], *, account_partner: str = ""):
    allowed = {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "PROGRAMFILES", "PROGRAMFILES(X86)",
               "PROGRAMDATA", "PROCESSOR_ARCHITECTURE", "OS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"}
    if account_partner:
        allowed.add("ALL_PROXY")
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home / "AppData/Roaming"),
               LOCALAPPDATA=str(home / "AppData/Local"), NO_COLOR="1")
    env["PATH"] = str(Path(entry[0]).parent) + os.pathsep + env.get("PATH", "")
    if account_partner:
        bypass = [item.strip() for item in env.get("NO_PROXY", "").split(",") if item.strip()]
        env["NO_PROXY"] = ",".join(dict.fromkeys([*bypass, "127.0.0.1", "localhost", "::1", "[::1]"]))
        inherit_account_proxy(env, account_partner)
    else:
        env["NO_PROXY"] = ",".join(filter(None, [env.get("NO_PROXY", ""), "127.0.0.1", "localhost"]))
    env["CODEX_HOME"] = str(home / ".codex")
    env["CLAUDE_CONFIG_DIR"] = str(home / ".claude")
    env["GROK_HOME"] = str(home / ".grok")
    env["KIMI_CODE_HOME"] = str(home / ".kimi-code")
    env["DSH_HOME"] = str(home / ".dsh")
    env["ZCODE_DATA_BASE_DIR"] = str(home)
    return env


def _file_uri(path: Path):
    helper_path = str(path.resolve())
    # Frozen Windows snapshots use the extended-length path prefix.
    if helper_path.startswith("\\\\?\\"):
        helper_path = helper_path[4:]
    return Path(helper_path).as_uri()


def _module_uri(name: str):
    return _file_uri(Path(__file__).with_name(name))


def unified_grok(config):
    return config.get("partner_id") == "grok" and str(config.get("release_version", "")).startswith("2.")


def grok_byok(config):
    return (unified_grok(config) and config.get("release_version") == "2.0.9" and config.get("route") == "api"
            and config.get("mode", "run") == "run")


def grok_byok_home(config):
    return Path(config["home"]) / "grok-build-v2-deepseek"


def uses_antigravity(config):
    entry = config.get('entry')
    return (config.get('partner_id') == 'gemini' and isinstance(entry, list) and bool(entry)
            and isinstance(entry[0], str) and Path(entry[0]).name.casefold() in {'agy.exe', 'agy'})


ANTIGRAVITY_DEEPSEEK_RELEASE = '1.5.25'
ANTIGRAVITY_DEEPSEEK_ALIASES = ('gemini-3.1-pro-preview', 'gemini-3.1-flash-lite-preview')


def antigravity_deepseek(config):
    return (uses_antigravity(config) and config.get('route') == 'api'
            and config.get('api_provider') in (None, 'deepseek'))


def _prepare_antigravity_settings(home, ask_approval, api_key_route):
    path = home / '.gemini/antigravity-cli/settings.json'
    try:
        settings = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        settings = {}
    if not isinstance(settings, dict):
        raise ValueError('Antigravity CLI 的原生设置格式不正确。')
    updates = {}
    if ask_approval and (settings.get('agentMode', '') != ''
                         or settings.get('toolPermission', 'request-review') not in ('request-review', 'strict')):
        raise ValueError('Antigravity CLI 的原生执行模式与「请求批准」不一致，请先核对原生设置。')
    if ask_approval:
        # In 1.5.25, omitting agentMode can activate Auto on eligible accounts.
        updates = {'agentMode': '', 'toolPermission': settings.get('toolPermission', 'request-review')}
    if api_key_route:
        updates['modelProvider'] = 'gemini'
    elif settings.get('modelProvider'):
        raise ValueError('此独立 Antigravity CLI 账号目录启用了 API 模式，请核对连接方式。')
    if any(settings.get(key) != value for key, value in updates.items()):
        _write(path, {**settings, **updates})


def _gemini_mcp_workspace_trusted(home, workspace):
    """Check pinned Gemini's explicit native trust rules without granting trust."""
    try:
        with (Path(home) / '.gemini/trustedFolders.json').open('rb') as stream:
            raw = stream.read(256 * 1024 + 1)
        if len(raw) > 256 * 1024:
            return False
        rules = json.loads(raw)
        if not isinstance(rules, dict):
            return False
        directory = Path(workspace).resolve()
        matches = []
        for name, level in rules.items():
            rule = Path(name)
            if not rule.is_absolute() or level not in {'TRUST_FOLDER', 'TRUST_PARENT', 'DO_NOT_TRUST'}:
                return False
            target = rule.parent if level == 'TRUST_PARENT' else rule
            if directory.is_relative_to(target.resolve()):
                matches.append((len(os.path.normpath(name)), level))
        if not matches:
            return False
        longest = max(length for length, _ in matches)
        return all(level != 'DO_NOT_TRUST' for length, level in matches if length == longest)
    except (OSError, ValueError, RuntimeError, TypeError):
        return False


def scene_mcp(config, cwd):
    from ..capabilities import mcp_config
    rows = config.get('scene_mcp') or []
    if not isinstance(rows, list) or len(rows) > 100:
        raise ValueError('冻结 MCP 清单不可用，未派发。')
    values = {}
    partner = config['partner_id']
    if rows and partner not in {'codex', 'deepseek', 'qwen', 'claude', 'grok', 'gemini', 'kimi', 'glm'}:
        raise ValueError('当前官方工作端未接入每任务 MCP。')
    if rows and partner == 'gemini' and not uses_antigravity(config) and not _gemini_mcp_workspace_trusted(config.get('home'), cwd):
        raise ValueError('Gemini 官方工作端须先信任此项目目录才能加载 MCP；未修改信任设置，未发送消息。')
    for row in rows:
        name = row['name']
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', name) or name in values:
            raise ValueError('冻结 MCP 名称无效或重复，未派发。')
        entry = mcp_config(row['config'])
        if partner in {'qwen', 'claude', 'grok', 'gemini', 'kimi'} and entry['transport'] == 'stdio' and Path(entry['cwd']).resolve() != Path(cwd).resolve():
            names = {'qwen': 'Qwen', 'claude': 'Claude Code', 'grok': 'Grok Build', 'gemini': 'Gemini', 'kimi': 'Kimi'}
            raise ValueError(names[partner] + ' 本机 MCP 的工作目录与该项目不同，未派发。')
        values[name] = entry
    return values


def _deepseek_web_observer(home: Path):
    # Web's official CLI has no --patch switch. Its profile loader automatically
    # reads this user layer. Keep original user YAML bytes and edit only our own
    # entry; compose inspects syntax without constructing !!js/custom values.
    import yaml
    helper = home / ".dsh/.workdesk/login-observer.mjs"
    _write(helper, Path(__file__).with_name("deepseek_login.mjs").read_text(encoding="utf-8"))
    uri = _file_uri(helper)
    path = home / ".dsh/profiles/web/cordis.patch.yml"
    original = path.read_bytes().decode("utf-8") if path.exists() else ""
    def write_patch(text):
        # Text-mode I/O would normalize or duplicate Windows CRLF sequences.
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name("." + path.name + "." + uuid.uuid4().hex)
        temp.write_bytes(text.encode("utf-8"))
        if os.name != "nt":
            temp.chmod(0o600)
        temp.replace(path)
    document = yaml.compose(original, Loader=yaml.SafeLoader)
    if document is not None and not isinstance(document, yaml.SequenceNode):
        raise ValueError("The official DeepSeek Web profile patch must be a patch list")
    for patch in document.value if document else []:
        if not isinstance(patch, yaml.MappingNode):
            continue
        for key, inserts in patch.value:
            if key.value != "insert" or not isinstance(inserts, yaml.SequenceNode):
                continue
            for entry in inserts.value:
                if not isinstance(entry, yaml.MappingNode):
                    continue
                fields = {key.value: value for key, value in entry.value}
                if fields.get("id") and fields["id"].value == "workdesk-login-state":
                    name = fields.get("name")
                    if not isinstance(name, yaml.ScalarNode):
                        raise ValueError("The Workdesk DeepSeek login observer entry is invalid")
                    if name.value != uri:
                        write_patch(original[:name.start_mark.index] + json.dumps(uri) + original[name.end_mark.index:])
                    return
    patch = json.dumps({"insert": [{"id": "workdesk-login-state", "name": uri}]})
    if document is not None and document.flow_style:
        position = document.end_mark.index - 1
        updated = original[:position] + (", " if document.value else "") + patch + original[position:]
    else:
        position = document.end_mark.index if document is not None else len(original)
        updated = original[:position] + "\n# Workdesk official login observer\n- " + patch + "\n" + original[position:]
    write_patch(updated)


def build_launch(config: dict) -> LaunchSpec:
    partner, mode, route = config["partner_id"], config.get("mode", "run"), config.get("route", "account")
    if partner not in PARTNERS or mode not in {"run", "login", "inspect"} or route not in {"api", "account"}:
        raise ValueError("Unknown official partner, route or mode")
    permission = checked_permission(config) if mode == "run" else None
    entry = config["entry"]
    if not isinstance(entry, list) or not entry or any(not isinstance(v, str) or not v or "\0" in v for v in entry):
        raise ValueError("A fixed official component argv is required")
    if not Path(entry[0]).is_absolute() or not Path(entry[0]).is_file() or Path(entry[0]).suffix.lower() in {".cmd", ".bat", ".ps1"}:
        raise ValueError("The official entry must be an existing absolute executable, not a shell script")
    home, workspace = Path(config["home"]), Path(config["workspace"])
    if not home.is_absolute() or not workspace.is_absolute() or not workspace.is_dir():
        raise ValueError("Home and existing workspace must be absolute")
    substitute_antigravity = antigravity_deepseek(config)
    if substitute_antigravity:
        if config.get('release_version') != ANTIGRAVITY_DEEPSEEK_RELEASE:
            raise ValueError('此 Antigravity CLI 版本尚未核对 DeepSeek API 的原生消息格式。')
        home /= 'antigravity-deepseek'
    grok_v2 = unified_grok(config)
    if grok_v2:
        if route == "account":
            home = home / "grok-build-v2"
        elif grok_byok(config):
            home = grok_byok_home(config)
        else:
            raise ValueError("该 Grok Build 版本未核实 DeepSeek API 接法。")
    home.mkdir(parents=True, exist_ok=True)
    # Account-mode startup also needs the official home to exist. API preset
    # writers happened to create it; login/inspection must prepare it explicitly.
    native_folder = {"codex": ".codex", "claude": ".claude", "qwen": ".qwen", "gemini": ".gemini",
                     "kimi": ".kimi-code", "grok": ".grok", "deepseek": ".dsh", "glm": ".zcode"}[partner]
    (home / native_folder).mkdir(parents=True, exist_ok=True)
    env = _environment(home, entry, account_partner=partner if route == "account" else "")
    if partner == "deepseek" and mode == "run":
        # The official skill-office provider uses the user Python when no DSH
        # primary runtime is configured. Workdesk ships its Office libraries here.
        env["PATH"] = os.pathsep.join([str(Path(entry[0]).parent), str(Path(sys.executable).parent),
                                      env["PATH"].partition(os.pathsep)[2]])
    options = config.get("options") or {}
    auth_options = config.get("auth_options") or {}
    allowed_auth = {"codex": {"auth_method": {"chatgpt", "chatgptDeviceCode"}},
                   "claude": {"auth_method": {"claudeai", "console", "sso"}},
                   "grok": {"auth_method": {"device_auth", "oauth"}},
                   "qwen": {"auth_method": {"qwen-oauth"}},
                   "gemini": {"auth_method": {"oauth-personal"}},
                   "kimi": {"region": {"mainland-cn", "global"}},
                   "glm": {"provider": {"bigmodel", "zai"}}, "deepseek": {}}[partner]
    if not isinstance(auth_options, dict) or any(k not in allowed_auth or v not in allowed_auth[k] for k, v in auth_options.items()):
        raise ValueError("Unsupported official account option")
    # Optional shell selection is an explicit dependency reference, not PATH discovery.
    if options.get("shell_path"):
        shell = Path(options["shell_path"])
        if not shell.is_absolute() or not shell.is_file():
            raise ValueError("The configured shell dependency is missing")
        env.update(CLAUDE_CODE_GIT_BASH_PATH=str(shell), KIMI_SHELL_PATH=str(shell))
    argv, protocol, limitations = list(entry), "acp", []
    model = config.get("model")
    url, token = config.get("gateway_url"), config.get("gateway_token")
    antigravity = uses_antigravity(config)
    if route == "api" and mode == "run":
        api = validate_binding(config)
        api_id, api_name = api["id"], api["name"]
        model_meta = next((row for row in api["models"] if row["id"] == model), {})
        if antigravity and not substitute_antigravity:
            if api_id != "gemini" or not config.get("api_key"):
                raise ValueError("Antigravity CLI 的 API 连接需要对应的 Google Gemini API Key。")
        elif not model or not url or not token or not url.startswith("http://127.0.0.1:"):
            raise ValueError("API runs require the frozen model and a running bound loopback gateway")
        if substitute_antigravity:
            if options.get('reasoningEffort') not in (None, '', 'default'):
                raise ValueError('Antigravity CLI 的 DeepSeek 工具接线使用非思考模式，请选择默认强度。')
            env.update(GOOGLE_GEMINI_BASE_URL=url, GEMINI_API_KEY=token)
            limitations.append('ANTIGRAVITY_DEEPSEEK_TOOL_CALLS_USE_NON_THINKING_MODE')
        elif antigravity:
            env["GEMINI_API_KEY"] = config["api_key"]
            limitations.append("ANTIGRAVITY_NATIVE_API; ONLY_NATIVE_USAGE_RECEIPTS_AVAILABLE")
        elif partner == "codex":
            provider = "workdesk_" + api_id
            config_text = '\n'.join([
                'model = ' + _text(model), 'model_provider = ' + _text(provider),
                'forced_login_method = "api"',
                '[model_providers.' + provider + ']', 'name = ' + _text(api_name),
                'base_url = ' + _text(url), 'wire_api = "responses"',
                'env_key = "WORKDESK_RUN_TOKEN"', 'requires_openai_auth = false',
                'request_max_retries = 0', 'stream_max_retries = 0', ''])
            _write(home / ".codex/config.toml", config_text)
            env["WORKDESK_RUN_TOKEN"] = token
        elif partner == "deepseek":
            if api_id == "deepseek":
                env.update(DEEPSEEK_API_KEY=token, DEEPSEEK_BASE_URL=url)
            else:
                env["WORKDESK_RUN_TOKEN"] = token
                overlay = home / ".dsh/.workdesk/api-provider.patch.yml"
                _write(overlay, json.dumps([{"id": "llm-pi-ai", "config": {"providers": {"workdesk_api_" + api_id: {
                    "apiKeyEnv": "WORKDESK_RUN_TOKEN", "displayName": api_name,
                    "api": "openai-completions", "baseURL": url + "/v1", "models": [{"id": model, "name": model,
                    **({"contextWindow": model_meta["context_tokens"]} if model_meta.get("context_tokens") else {})}],
                    "compat": {"supportsUsageInStreaming": True}}}}}]))
        elif partner == "qwen":
            env.update(OPENAI_API_KEY=token, OPENAI_BASE_URL=url + "/v1", OPENAI_MODEL=model)
            _write(home / ".qwen/settings.json", {"security": {"auth": {"selectedType": "openai"}},
                   "model": {"name": model}, "modelProviders": {"openai": [{"id": model, "name": api_name + " via Workdesk",
                   "baseUrl": url + "/v1", "envKey": "OPENAI_API_KEY"}]}})
        elif partner == "claude":
            env.update(ANTHROPIC_BASE_URL=url + "/anthropic", ANTHROPIC_AUTH_TOKEN=token,
                       ANTHROPIC_MODEL=model, ANTHROPIC_DEFAULT_OPUS_MODEL=model,
                       ANTHROPIC_DEFAULT_SONNET_MODEL=model, ANTHROPIC_DEFAULT_HAIKU_MODEL=model,
                       ANTHROPIC_DEFAULT_FABLE_MODEL=model,
                       CLAUDE_CODE_SUBAGENT_MODEL=model)
        elif partner == "grok":
            if grok_v2:
                if api_id != "deepseek" or not re.fullmatch(r"http://127\.0\.0\.1:\d{1,5}", url):
                    raise ValueError("Grok Build 2.0.9 的新版 API 路径仅接入 Workdesk 本地 DeepSeek 转发。")
                if not model_meta or not isinstance(model_meta.get("context_tokens"), int):
                    raise ValueError("新版 Grok Build 需要 DeepSeek 目录中已登记的型号。")
                approval_mode = {"workspace": "ask", "full": "always-approve"}[permission["value"]]
                env["GROK_MODELS_BASE_URL"] = url + "/v1"
                _write(home / ".grok/config.toml", '\n'.join([
                    '[models]', 'default = ' + _text(model), 'allowed_models = [' + _text(model) + ']',
                    '[model.' + _text(model) + ']', 'model = ' + _text(model), 'base_url = ' + _text(url + "/v1"),
                    'env_key = "WORKDESK_RUN_TOKEN"', 'api_backend = "chat_completions"',
                    'context_window = ' + str(model_meta["context_tokens"]), '[ui]',
                    'permission_mode = ' + _text(approval_mode),
                    *(['[permission]', 'ask = ["Edit"]'] if approval_mode == "ask" else []), '']))
            else:
                native_id = "workdesk_" + api_id
                _write(home / ".grok/config.toml", '\n'.join(['[models]', 'default = ' + _text(native_id),
                       '[model.' + native_id + ']', 'model = ' + _text(model), 'base_url = ' + _text(url + "/v1"),
                       'env_key = "WORKDESK_RUN_TOKEN"', 'api_backend = "chat_completions"', '']))
            env["WORKDESK_RUN_TOKEN"] = token
        elif partner == "gemini":
            env.update(GOOGLE_GEMINI_BASE_URL=url, GEMINI_API_KEY=token)
            settings_path = home / ".gemini/settings.json"
            settings = json.loads(settings_path.read_text(encoding="utf-8")) if settings_path.exists() else {}
            settings.setdefault("security", {}).setdefault("auth", {})["selectedType"] = "gemini-api-key"
            settings.setdefault("model", {})["name"] = model
            # Official customAliases replace a built-in alias as a whole. The
            # 0.71.1 chat-base preset includes topK=64, which DeepSeek cannot
            # represent. Configure that default out before native serialization;
            # preserve explicit user aliases/overrides so unsupported topK is
            # still rejected by the gateway rather than silently discarded.
            if api_id != "gemini":
                aliases = settings.setdefault("modelConfigs", {}).setdefault("customAliases", {})
                if api_id == "deepseek":
                    aliases.setdefault("chat-base", {"extends": "base", "modelConfig": {"generateContentConfig": {
                        "thinkingConfig": {"includeThoughts": True}, "temperature": 1, "topP": 0.95}}})
                else:
                    # Official presets can configure defaults out before native
                    # serialization. Explicit user aliases are left intact and
                    # unsupported choices are rejected by the wire adapter.
                    aliases.setdefault("base", {"modelConfig": {"generateContentConfig": {}}})
                    for alias, parent in (("chat-base", "base"), ("chat-base-2.5", "chat-base"), ("chat-base-3", "chat-base")):
                        aliases.setdefault(alias, {"extends": parent, "modelConfig": {"generateContentConfig": {}}})
            _write(settings_path, settings)
            if api_id != "gemini":
                limitations.append("GEMINI_NATIVE_VENDOR_SAMPLING_DEFAULTS_CONFIGURED_FOR_API_BRIDGE; EXPLICIT_UNSUPPORTED_OPTIONS_REJECTED")
                limitations += ["Google-hosted search/embedding are not substituted", "Token preflight is a labelled UTF-8 byte estimate"]
        elif partner == "kimi":
            native_id = "workdesk-" + api_id
            _write(home / ".kimi-code/config.toml", '\n'.join(['default_model = ' + _text(native_id),
                   '[providers.' + native_id + ']', 'type = "openai"', 'base_url = ' + _text(url + "/v1"),
                   'api_key_env = "WORKDESK_RUN_TOKEN"', '[models.' + native_id + ']',
                   'provider = ' + _text(native_id), 'model = ' + _text(model),
                   'max_context_size = ' + str(int(options.get("context_tokens", model_meta.get("context_tokens", 1048576)))), '']))
            env["WORKDESK_RUN_TOKEN"] = token
            if not model_meta.get("context_tokens") and not options.get("context_tokens"):
                limitations.append("CUSTOM_API_MODEL_CONTEXT_USES_NATIVE_DEFAULT; PROVIDER_LIMIT_UNVERIFIED")
        elif partner == "glm":
            native_id = "workdesk_" + api_id
            _write(home / ".zcode/v2/provider_config.json", {"schemaVersion": 1, "config": {
                "providerConfigRules": {"providerRules": [{"providerId": native_id, "providerName": api_name + " via Workdesk",
                    "config": {"group": "standard-personal", "access": {"type": "api-key", "apiKey": token},
                               "api": {"type": "openai-chat-completions", "baseUrl": url + "/v1"}, "personalModelIds": [model]}}]},
                "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
                "defaultModelSelection": {"providerId": native_id, "modelId": model}}})
    if partner == "codex":
        if options.get("serviceTier")=="fast":
            if route!="account" or mode!="run":
                raise ValueError("快速模式仅适用于支持该选项的官方账号型号。")
            argv += ["-c", "features.fast_mode=true"]
        argv += ["app-server", "--listen", "stdio://"]
        protocol = "codex"
    elif partner == "deepseek":
        if mode == "login":
            argv += ["--profile", "web", "--host", "127.0.0.1", "--port", "0", "--no-open"]
            _deepseek_web_observer(home)
            env["WORKDESK_AUTH_EVENT_TOKEN"] = uuid.uuid4().hex
            protocol = "login-text"
            limitations.append("Official Web profile provides account login; process stays open until explicitly stopped")
        else:
            argv += ["--profile", "sdk"]
            protocol = "deepseek"
            if route == "api" and mode == "run" and api_id != "deepseek":
                argv += ["--patch", str(home / ".dsh/.workdesk/api-provider.patch.yml")]
            if route == "account":
                overlay = home / ".dsh/.workdesk/account-selection.patch.yml"
                _write(overlay, json.dumps([{"insert": [{"id": "workdesk-account-selection",
                    "name": _module_uri("deepseek_account.mjs")}]}]))
                argv += ["--patch", str(overlay)]
            if mode == 'run' and config.get('_workspace_steer_session'):
                overlay = home / '.dsh/.workdesk/workspace-steer.patch.yml'
                _write(overlay,json.dumps([{'insert':[{'id':'workdesk-workspace-steer',
                    'name':_module_uri('deepseek_workspace_steer.mjs')}]}]))
                env['WORKDESK_SDK_STEER_TOKEN']=uuid.uuid4().hex
                env['WORKDESK_SDK_STEER_SESSION']=config['_workspace_steer_session']
                argv += ['--patch',str(overlay)]
    elif partner == "qwen":
        argv += ["--acp"]
    elif partner == "claude":
        if mode == "login":
            argv += ["auth", "login"]
            if auth_options.get("auth_method"):
                argv += ["--" + auth_options["auth_method"]]
            protocol = "login-text"
        elif mode == "inspect":
            argv += ["auth", "status", "--json"]
            protocol = "auth-status"
        else:
            argv += ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"]
            if route == "account":
                if model and model!="official-default":
                    argv += ["--model",model]
                if options.get("reasoningEffort") not in (None,"default"):
                    argv += ["--effort",options["reasoningEffort"]]
            argv += ["--permission-mode", permission["native"]["permission_mode"], "--permission-prompts", "host"]
            if permission["value"] == "full":
                argv += ["--allow-dangerously-skip-permissions"]
            session_id = config.get("session_id")
            if config.get("resume"):
                try:
                    exact = str(uuid.UUID(session_id)) == session_id
                except (ValueError, TypeError, AttributeError):
                    exact = False
                if not exact:
                    raise ValueError("Claude Code 续跑缺少准确的原生会话 UUID，未新建会话。")
                argv += ["--resume=" + session_id]
            elif session_id:
                argv += ["--session-id=" + session_id]
            servers = scene_mcp(config, workspace)
            if servers:
                scoped = {name: ({"type": "http", "url": value["url"]} if value["transport"] == "http"
                                 else {"type": "stdio", "command": value["command"], "args": value["args"]})
                          for name, value in servers.items()}
                # Do not replace the user's native MCP settings or disable
                # their other providers. Only this launch reads this overlay.
                overlay = home / ".claude/.workdesk" / ("scene-mcp-" + uuid.uuid4().hex + ".json")
                _write(overlay, {"mcpServers": scoped})
                argv += ["--mcp-config", str(overlay)]
            protocol = "claude"
    elif partner == "grok":
        if grok_v2:
            native_config = home / ".grok/config.toml"
            if not native_config.exists():
                # Constrain the native picker as well as Workdesk's route and model selection.
                _write(native_config, '[models]\nallowed_models = ["grok-*"]\n')
            argv += ["--no-auto-update"]
        if mode == "login":
            device = auth_options.get("auth_method") != "oauth"
            argv += ["login", "--device-auth" if device else "--oauth"]
            protocol = "login-text"
        else:
            if config.get("resume") and (not isinstance(config.get("session_id"), str) or not config["session_id"].strip()):
                raise ValueError("Grok Build 续跑缺少准确的原生会话编号，未新建会话。")
            if grok_v2:
                if permission:
                    approval_flags = {"workspace": ["--permission-mode", "default"], "full": ["--always-approve"]}
                    argv += approval_flags[permission["value"]]
                if grok_byok(config):
                    argv += ["--model", model]
                argv += ["acp"]
            else:
                argv += ["agent", "--no-leader", *permission["native"]["argv"], "stdio"] if permission else ["agent", "--no-leader", "stdio"]
    elif partner == "gemini":
        servers = scene_mcp(config, workspace) if mode == "run" else {}
        if antigravity:
            gemini_dir = str(home / '.gemini')
            argv += ['acp', '--gemini-dir', gemini_dir, '--app-data-dir', 'antigravity-cli', '--disable-telemetry']
            env.update(GEMINI_HOME=gemini_dir, AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1', AGY_CLI_DISABLE_AUTO_UPDATE='true')
            if permission and permission['value'] == 'auto':
                raise ValueError('Antigravity CLI 未核实自动批准编辑模式，请选择请求批准。')
            if permission:
                _prepare_antigravity_settings(home, permission['value'] == 'workspace', route == 'api')
            if permission and permission['value'] == 'full':
                argv.append('--dangerously-skip-permissions')
            if any(server['transport'] == 'http' for server in servers.values()):
                argv.append('--process-per-session')
        else:
            argv += ["--experimental-acp"]
            if model and model != 'official-default' and mode == "run":
                argv += ["--model", model]
    elif partner == "kimi":
        if mode == "login":
            # The installed server advertises terminal-auth: run its exact
            # official login command, rather than inventing authenticate RPC.
            argv += ["login"]
            if auth_options.get("region"):
                argv += ["--region", auth_options["region"]]
            protocol = "login-text"
        else:
            argv += ["acp"]
    elif partner == "glm":
        if mode == "login":
            argv += ["login", auth_options.get("provider", "zai"), "--no-browser", "--json"]
            protocol = "login-text"
        else:
            argv += ["app-server"]
            protocol = "zcode"
    if partner == "deepseek" and mode == "run":
        native = permission["native"]
        if permission["value"] == "workspace":
            env["WORKDESK_SDK_FILES_RUN"] = uuid.uuid4().hex
            if config.get('discussion_read_root'):
                env['WORKDESK_DISCUSSION_READ_ROOT'] = config['discussion_read_root']
            guard = home / ".dsh/.workdesk/workspace-files.patch.yml"
            _write(guard, json.dumps([{"insert": [{"id": "workdesk-workspace-files",
                "name": _module_uri("deepseek_workspace_files.mjs")}]}]))
            argv += ["--patch", str(guard)]
            limitations.append("DEEPSEEK_WORKSPACE_FILE_TOOLS_GUARDED; SHELL_AND_MCP_HAVE_SEPARATE_NATIVE_PERMISSIONS")
        overlay = home / ".dsh/.workdesk/permissions.patch.yml"
        _write(overlay, json.dumps([{"id": "sandbox-policy", "config": {"mode": native["sandbox"]}},
                                   {"id": "approval", "config": {"policy": native["approval"]}},
                                   {"id": "permission", "config": {"defaultPreset": native["preset"]}}]))
        argv += ["--patch", str(overlay)]
        servers = scene_mcp(config, workspace)
        if servers:
            entries = []
            for name, cfg in servers.items():
                native_cfg = {'serverName': name, **cfg}
                if native_cfg['transport'] == 'http':native_cfg['transport'] = 'streamable-http'
                entries.append({'id': 'workdesk-' + name, 'name': '@deepseek-ai/dsh-mcp-client', 'config': native_cfg})
            overlay = home / '.dsh/.workdesk/scene-mcp.patch.yml'
            _write(overlay, json.dumps([{'insert': entries}], ensure_ascii=False))
            argv += ['--patch', str(overlay)]
    return LaunchSpec(argv, env, str(workspace), protocol, partner, route, mode,
                      "OFFICIAL_NATIVE_RUNTIME", limitations)
