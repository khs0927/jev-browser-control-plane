#!/usr/bin/env python3
"""OpenAI-compatible local router for the Meta Muse Code model API.

Talk to `http://127.0.0.1:18768/v1/chat/completions` on this machine.
This router translates each request into Muse's /v1/responses endpoint, which
is the only endpoint that works with a Muse Code subscription key
(chat/completions is rejected with client_attestation_denied).

Operational facts:
  * `/v1/responses` works with a Muse Code subscription key; upstream
    `/v1/chat/completions` rejects it with client_attestation_denied.
  * Colliding builtin tool names are renamed to client_<name> outbound and
    restored inbound. The old five-tool cap is obsolete: all 12 diagnostic
    tools were accepted and a trailing tool called on 2026-11-23.
  * `x-client-id: tbh:exec` is kept as documented by the original Minis setup
    (harmless in this environment).
  * Keys minted from `/muse-code/key` (with the account refresh token) live
    24h; on upstream 401 we mint once and retry.

Configuration lives in environment variables or config files, never in source.
"""
import http.server
import json
import os
import ssl
import threading
import time
import urllib.error
import urllib.request

HOST = os.environ.get("MUSE_ROUTER_HOST", "127.0.0.1")
PORT = int(os.environ.get("MUSE_ROUTER_PORT", "18768"))
BASE_URL = os.environ.get("MUSE_BASE_URL", "https://api.meta.ai").rstrip("/")
CLIENT_ID = os.environ.get("MUSE_CLIENT_ID", "tbh:exec")
USER_AGENT = os.environ.get("MUSE_USER_AGENT", "muse-build/1")
MIN_MAX_TOKENS = int(os.environ.get("MUSE_MIN_MAX_TOKENS", "16384"))
MODELS_TTL = int(os.environ.get("MUSE_MODELS_TTL", "30"))
ERROR_DUMP = os.environ.get("MUSE_ERROR_DUMP", os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "logs", "last_error.json"))
DEFAULT_EFFORT = os.environ.get("MUSE_DEFAULT_EFFORT", "high")
# 1 (default) = real upstream streaming passthrough for chat.completions
# stream:true; 0 = prior buffered mode (upstream stream:false + synthetic SSE).
STREAM_PASSTHROUGH = os.environ.get("MUSE_STREAM_PASSTHROUGH", "1") not in ("0", "false", "no", "")
# Extra upstream calls issued when a response hits max_output_tokens.
MAX_CONTINUATIONS = int(os.environ.get("MUSE_MAX_CONTINUATIONS", "3"))
CONTINUATION_PROMPT = os.environ.get(
    "MUSE_CONTINUATION_PROMPT",
    "Continue exactly where you left off. Do not repeat content.")

# Tools whose names collide with Muse Code builtins (observed 2026-11-02).
# Declaring a function tool with one of these names returns 403
# client_attestation_denied on subscription keys. Community adapters
# (opencode-muse-auth family) rename them to client_<name> outbound and
# restore them inbound; we do the same.
COLLIDING_TOOLS = {
    "read_file", "bash", "write_file", "edit_file", "write_todos",
    "web_search", "tool_search", "subagent_send_message", "subagent_cancel",
    "workflow",
}
RENAME_PREFIX = "client_"


def _rename_tool(name):
    if name in COLLIDING_TOOLS:
        return RENAME_PREFIX + name
    return name


def _restore_tool(name):
    if isinstance(name, str) and name.startswith(RENAME_PREFIX) and name[len(RENAME_PREFIX):] in COLLIDING_TOOLS:
        return name[len(RENAME_PREFIX):]
    return name


def _fix_function_names(obj):
    """Recursively restore client_<name> -> <name> in response objects."""
    if isinstance(obj, dict):
        if obj.get("type") == "function_call" and "name" in obj:
            obj["name"] = _restore_tool(obj["name"])
        for v in obj.values():
            _fix_function_names(v)
    elif isinstance(obj, list):
        for v in obj:
            _fix_function_names(v)
    return obj


def sanitize_tools(tools):
    """Normalize, dedupe, and rename collisions without hiding caller tools."""
    if not isinstance(tools, list):
        return None
    seen = set()
    out = []
    for t in tools:
        name = _tool_name(t)
        if not name or name in seen:
            continue
        seen.add(name)
        fn = t.get("function") if isinstance(t.get("function"), dict) else {}
        out.append({
            "type": "function",
            "name": _rename_tool(name),
            "description": fn.get("description") or t.get("description") or "",
            "parameters": fn.get("parameters") or t.get("parameters") or {"type": "object", "properties": {}},
        })
    names = [tool["name"] for tool in out]
    if len(names) != len(set(names)):
        raise ValueError("ambiguous tool names after Muse renaming")
    return out


def _tool_choice(choice, tools):
    if isinstance(choice, dict) and choice.get("type") == "function":
        fn = choice.get("function") or {}
        name = _rename_tool(fn.get("name") or choice.get("name"))
        if not name or not any(t.get("name") == name for t in (tools or [])):
            raise ValueError("chosen tool was not declared")
        return {"type": "function", "name": name}
    return choice

CREDENTIALS_JSON = os.environ.get(
    "MUSE_CREDENTIALS_JSON",
    r"C:\Users\USER\.aside\u\2\credentials.json")
MODELS_JSON = os.environ.get(
    "MUSE_MODELS_JSON",
    r"C:\Users\USER\.aside\u\2\models.json")
AUTH_FILE = os.environ.get("MUSE_AUTH_FILE", os.path.expanduser("~/.config/muse/auth.json"))
MINT_URL = os.environ.get("MUSE_MINT_URL", "https://api.meta.ai/muse-code/key")

_models_cache = {"at": 0.0, "data": None}
_models_lock = threading.Lock()
_refresh_token = None
_refresh_checked = False


def _load_refresh_token():
    global _refresh_token, _refresh_checked
    if _refresh_checked:
        return _refresh_token
    _refresh_checked = True
    try:
        with open(CREDENTIALS_JSON, "r", encoding="utf-8") as f:
            obj = json.load(f)
        mm = obj.get("meta-muse") or {}
        rt = mm.get("refresh") or mm.get("refresh_token")
        if isinstance(rt, str) and len(rt) > 20:
            _refresh_token = rt
    except Exception:
        pass
    return _refresh_token


def _api_key():
    key = os.environ.get("MUSE_API_KEY")
    if key:
        return key
    try:
        with open(CREDENTIALS_JSON, "r", encoding="utf-8") as f:
            obj = json.load(f)
        access = (obj.get("meta-muse") or {}).get("access")
        if isinstance(access, str) and len(access) > 10:
            return access
    except Exception:
        pass
    try:
        with open(AUTH_FILE, "r", encoding="utf-8") as f:
            obj = json.load(f)
        return obj["providers"]["meta"]["api_key"]
    except Exception:
        return None


def _router_secret():
    try:
        with open(MODELS_JSON, "r", encoding="utf-8") as f:
            obj = json.load(f)
        return (obj.get("providers") or {}).get("meta-muse", {}).get("apiKey")
    except Exception:
        return None


_SSL_CTX = ssl.create_default_context()

# ---- persistent upstream connections (keep-alive, one per thread) ----
import http.client
import urllib.parse

_tls = threading.local()
_UP = urllib.parse.urlsplit(BASE_URL)


def _new_conn(timeout):
    host = _UP.hostname
    if _UP.scheme == "https":
        return http.client.HTTPSConnection(host, _UP.port or 443, timeout=timeout, context=_SSL_CTX)
    return http.client.HTTPConnection(host, _UP.port or 80, timeout=timeout)


def _open(method, path, body=None, key=None, timeout=180, accept=None):
    """Send a request on a pooled keep-alive connection; returns HTTPResponse.
    The caller must fully read (or close) the response before the next call."""
    key = key or _api_key()
    if not key:
        raise RuntimeError("no Muse API key: set MUSE_API_KEY or provide credentials.json meta-muse.access")
    headers = {
        "Authorization": "Bearer " + key,
        "x-client-id": CLIENT_ID,
        "User-Agent": USER_AGENT,
        "x-api-version": "1.0.0",
        "Connection": "keep-alive",
    }
    if accept:
        headers["Accept"] = accept
    if body is not None:
        headers["Content-Type"] = "application/json"
    full_path = (_UP.path.rstrip("/") + path) if _UP.path not in ("", "/") else path
    for attempt in range(2):
        conn = getattr(_tls, "conn", None)
        if conn is None:
            conn = _new_conn(timeout)
            _tls.conn = conn
        try:
            conn.timeout = timeout
            if conn.sock is not None:
                conn.sock.settimeout(timeout)
            conn.request(method, full_path, body=body, headers=headers)
            return conn.getresponse()
        except (http.client.HTTPException, ConnectionError, OSError):
            try:
                conn.close()
            except Exception:
                pass
            _tls.conn = None
            if attempt == 1:
                raise


def _drop_conn():
    conn = getattr(_tls, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
    _tls.conn = None


def _upstream(method, path, data=None, timeout=120, key=None, headers_extra=None):
    body = None if data is None else json.dumps(data).encode("utf-8")
    resp = _open(method, path, body=body, key=key, timeout=timeout)
    raw = resp.read() or b""
    if resp.getheader("Connection", "").lower() == "close":
        _drop_conn()
    try:
        obj = json.loads(raw) if raw else {}
    except Exception:
        obj = {"error": {"message": raw[:300].decode("utf-8", errors="ignore")}}
    return resp.status, obj


def _mint_refresh_key(refresh):
    body = b"{}"
    req = urllib.request.Request(MINT_URL, data=body, method="POST")
    req.add_header("Authorization", "Bearer " + refresh)
    req.add_header("Accept", "application/json")
    req.add_header("Content-Type", "application/json")
    req.add_header("x-api-version", "1.0.0")
    resp = urllib.request.urlopen(req, context=_SSL_CTX, timeout=30)
    obj = json.loads(resp.read())
    key = obj.get("api_key")
    if not isinstance(key, str) or len(key) < 20:
        raise RuntimeError("mint response missing api_key")
    return key


def _call_upstream_with_retry(method, path, data=None, timeout=120):
    """Single 401 retry after minting a fresh key from the account refresh token."""
    key = _api_key()
    status, body = _upstream(method, path, data=data, timeout=timeout, key=key)
    if status == 401:
        refresh = _load_refresh_token()
        if refresh:
            try:
                fresh = _mint_refresh_key(refresh)
                os.environ["MUSE_API_KEY"] = fresh
                return _upstream(method, path, data=data, timeout=timeout, key=fresh)
            except Exception:
                pass
    return status, body


def _merge_responses(acc, nxt):
    acc["output"] = (acc.get("output") or []) + (nxt.get("output") or [])
    a, b = acc.get("usage") or {}, nxt.get("usage") or {}
    acc["usage"] = {k: a.get(k, 0) + b.get(k, 0)
                    for k in ("input_tokens", "output_tokens", "total_tokens")}
    acc["status"] = nxt.get("status")
    acc["incomplete_details"] = nxt.get("incomplete_details")
    acc["error"] = nxt.get("error")
    return acc


def _upstream_with_continuation(payload):
    """Continue text on a token limit, always using the latest response ID."""
    status, resp = _call_upstream_with_retry("POST", "/v1/responses", payload)
    if status != 200:
        return status, resp
    _response_finish(resp)
    latest = resp
    for _ in range(MAX_CONTINUATIONS):
        if latest.get("status") != "incomplete":
            break
        if (latest.get("incomplete_details") or {}).get("reason") != "max_output_tokens":
            break
        # A truncated tool call must not be executed or replayed by a continuation.
        if any(i.get("type") == "function_call" or any(c.get("type") == "refusal" for c in (i.get("content") or []))
               for i in (latest.get("output") or [])):
            break
        previous_id = latest.get("id")
        if not previous_id:
            raise RuntimeError("Muse continuation missing response ID")
        cont = dict(payload, previous_response_id=previous_id, input=CONTINUATION_PROMPT)
        status, nxt = _call_upstream_with_retry("POST", "/v1/responses", cont)
        if status != 200:
            return status, nxt
        _response_finish(nxt)
        latest = nxt
        resp = _merge_responses(resp, nxt)
    return status, resp


def _text_from_content(content):
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if item.get("type") in ("text", "input_text", "output_text"):
                    parts.append(item.get("text", ""))
                elif "text" in item:
                    parts.append(item.get("text", ""))
        return "".join(parts)
    if isinstance(content, dict):
        return content.get("text", "") or str(content)
    return str(content)


def _tool_name(t):
    if not isinstance(t, dict):
        return ""
    return t.get("function", {}).get("name") or t.get("name") or ""


def chat_to_responses(req):
    model = req.get("model") or "muse-spark-1.3"
    messages = req.get("messages") or []
    instructions_parts = []
    input_items = []

    for m in messages:
        role = m.get("role")
        content = _text_from_content(m.get("content"))
        if role in ("system", "developer"):
            if content:
                instructions_parts.append(content)
            continue
        if role == "user":
            input_items.append({"role": "user", "content": [{"type": "input_text", "text": content}]})
            continue
        if role == "assistant":
            if content:
                input_items.append({"role": "assistant", "content": [{"type": "output_text", "text": content}]})
            for tc in (m.get("tool_calls") or []):
                fn = tc.get("function") or {}
                input_items.append({
                    "type": "function_call",
                    "call_id": tc.get("id"),
                    "name": _rename_tool(fn.get("name")),
                    "arguments": fn.get("arguments", "{}"),
                })
            continue
        if role == "tool":
            input_items.append({
                "type": "function_call_output",
                "call_id": m.get("tool_call_id"),
                "output": content,
            })
            continue
        if content:
            input_items.append({"role": "user", "content": [{"type": "input_text", "text": content}]})

    tools = None
    for t in (req.get("tools") or []):
        if t.get("type") == "function":
            f = t.get("function") or {}
            tools = tools or []
            tools.append({
                "type": "function",
                "name": f.get("name"),
                "description": f.get("description", ""),
                "parameters": f.get("parameters") or {"type": "object", "properties": {}},
            })
    tools = sanitize_tools(tools)

    max_out = req.get("max_tokens") or req.get("max_completion_tokens") or req.get("max_output_tokens")
    if max_out is not None:
        try:
            max_out = max(int(max_out), MIN_MAX_TOKENS)
        except (TypeError, ValueError):
            max_out = MIN_MAX_TOKENS
    else:
        max_out = MIN_MAX_TOKENS

    effort = req.get("reasoning_effort") or DEFAULT_EFFORT

    payload = {
        "model": model,
        "input": input_items if input_items else "",
        "reasoning": {"effort": effort},
        "max_output_tokens": max_out,
        "stream": False,
    }
    if instructions_parts:
        payload["instructions"] = "\n\n".join(instructions_parts)
    if tools:
        payload["tools"] = tools
    if req.get("tool_choice") is not None:
        payload["tool_choice"] = _tool_choice(req["tool_choice"], tools)
    return payload


def _response_finish(resp, had_tools=False):
    if not isinstance(resp, dict) or resp.get("error") or resp.get("status") not in ("completed", "incomplete"):
        raise RuntimeError("Muse response did not complete successfully")
    if resp.get("status") == "incomplete":
        return "content_filter" if (resp.get("incomplete_details") or {}).get("reason") == "content_filter" else "length"
    return "tool_calls" if had_tools else "stop"


def responses_to_chat(resp, model):
    _response_finish(resp)
    text = ""
    refusal = ""
    function_calls = []
    for item in (resp.get("output") or []):
        itype = item.get("type")
        if itype == "message":
            for c in (item.get("content") or []):
                if c.get("type") in ("output_text", "text"):
                    text += c.get("text", "")
                elif c.get("type") == "refusal":
                    refusal += c.get("refusal", "")
        elif itype == "function_call" and resp.get("status") == "completed" and item.get("status") in (None, "completed"):
            function_calls.append(item)

    message = {"role": "assistant", "content": text if text else None}
    if refusal:
        message["refusal"] = refusal
        function_calls = []
    if function_calls:
        message["tool_calls"] = [
            {
                "id": fc.get("call_id") or fc.get("id"),
                "type": "function",
                "function": {
                    "name": _restore_tool(fc.get("name")),
                    "arguments": fc.get("arguments", "{}"),
                },
            }
            for fc in function_calls
        ]

    usage = resp.get("usage") or {}
    openai_usage = {
        "prompt_tokens": usage.get("input_tokens", 0),
        "completion_tokens": usage.get("output_tokens", 0),
        "total_tokens": usage.get("total_tokens", 0),
    }
    finish = _response_finish(resp, bool(function_calls))

    return {
        "id": resp.get("id", "chatcmpl-muse"),
        "object": "chat.completion",
        "created": int(resp.get("created_at") or time.time()),
        "model": resp.get("model") or model,
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": openai_usage,
    }


def _authorized(authorization):
    if not authorization:
        return False
    if not authorization.startswith("Bearer "):
        return False
    token = authorization[len("Bearer "):]
    allowed = [t for t in (_router_secret(), _api_key()) if isinstance(t, str) and t]
    return any(t == token for t in allowed)


def _send_json(handler, status, obj):
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(raw)))
    handler.end_headers()
    handler.wfile.write(raw)


def _send_sse(handler, events):
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.send_header("Cache-Control", "no-cache")
    handler.send_header("Connection", "close")
    handler.end_headers()
    for ev in events:
        handler.wfile.write(("data: " + json.dumps(ev, ensure_ascii=False) + "\n\n").encode("utf-8"))
        handler.wfile.flush()
    handler.wfile.write(b"data: [DONE]\n\n")
    handler.wfile.flush()


class MuseHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if not _authorized(self.headers.get("Authorization")):
            return _send_json(self, 401, {"error": "unauthorized"})
        if self.path == "/health":
            return _send_json(self, 200, {"status": "ok", "upstream": BASE_URL})
        if self.path.startswith("/v1/models"):
            try:
                now = time.time()
                with _models_lock:
                    if _models_cache["data"] is None or now - _models_cache["at"] > MODELS_TTL:
                        _st, data = _call_upstream_with_retry("GET", "/v1/models")
                        _models_cache["at"] = now
                        _models_cache["data"] = data
                    data = _models_cache["data"]
                return _send_json(self, 200, data)
            except Exception as e:
                return _send_json(self, 502, {"error": {"message": str(e)}})
        return _send_json(self, 404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not _authorized(self.headers.get("Authorization")):
            return _send_json(self, 401, {"error": "unauthorized"})
        if self.path.startswith("/v1/responses"):
            return self._handles_responses()
        if not self.path.startswith("/v1/chat/completions"):
            return _send_json(self, 404, {"error": {"message": "not found"}})
        return self._handle_chat()

    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b""
            return json.loads(raw.decode("utf-8")) if raw else {}
        except Exception as e:
            return {"__error__": "invalid json: %s" % e}

    def _handles_responses(self):
        """Passthrough for the Responses API with tool sanitization + 401-retry."""
        req = self._read_json_body()
        if "__error__" in req:
            return _send_json(self, 400, {"error": {"message": req["__error__"]}})
        try:
            sanitized = sanitize_tools(req.get("tools"))
            if sanitized is not None:
                req["tools"] = sanitized
            if req.get("tool_choice") is not None:
                req["tool_choice"] = _tool_choice(req["tool_choice"], sanitized)
        except (TypeError, ValueError) as e:
            return _send_json(self, 400, {"error": {"message": str(e)}})
        for item in (req.get("input") or []) if isinstance(req.get("input"), list) else []:
            if isinstance(item, dict) and item.get("type") == "function_call" and item.get("name"):
                item["name"] = _rename_tool(item["name"])
        if req.get("stream"):
            return self._pipe_responses_stream(req)
        try:
            status, body = _call_upstream_with_retry("POST", "/v1/responses", req)
        except Exception as e:
            try:
                os.makedirs(os.path.dirname(ERROR_DUMP), exist_ok=True)
                with open(ERROR_DUMP, "w", encoding="utf-8") as f:
                    json.dump({"error": str(e), "request": req}, f, ensure_ascii=False, indent=2)
            except Exception:
                pass
            return _send_json(self, 502, {"error": {"message": str(e)}})
        if status != 200:
            return _send_json(self, status, body)
        return _send_json(self, 200, _fix_function_names(body))

    def _open_stream(self, payload):
        """Open an upstream SSE stream; on 401 re-mint once. Returns (resp, None) or (None, (status, body))."""
        body = json.dumps(payload).encode("utf-8")
        resp = _open("POST", "/v1/responses", body=body, accept="text/event-stream")
        if resp.status == 401:
            resp.read()
            refresh = _load_refresh_token()
            if refresh:
                try:
                    fresh = _mint_refresh_key(refresh)
                    os.environ["MUSE_API_KEY"] = fresh
                    resp = _open("POST", "/v1/responses", body=body, key=fresh, accept="text/event-stream")
                except Exception:
                    pass
        if resp.status != 200:
            raw = resp.read() or b""
            try:
                obj = json.loads(raw) if raw else {}
            except Exception:
                obj = {"error": {"message": raw[:300].decode("utf-8", errors="ignore")}}
            return None, (resp.status, obj)
        return resp, None

    @staticmethod
    def _iter_sse(resp):
        """Parse complete SSE events, including no-space data fields and CRLF."""
        data = []
        while True:
            line = resp.readline()
            if not line:
                return
            line = line.rstrip(b"\r\n")
            if not line:
                if not data:
                    continue
                raw = b"\n".join(data)
                data = []
                if raw.strip() == b"[DONE]":
                    return
                obj = json.loads(raw)
                if not isinstance(obj, dict):
                    raise ValueError("invalid Muse SSE event")
                yield obj
            elif line.startswith(b"data:"):
                value = line[5:]
                data.append(value[1:] if value.startswith(b" ") else value)

    def _sse_headers(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()

    def _sse_error(self):
        error = {"error": {"type": "upstream_stream_error",
                           "message": "Muse upstream did not complete the response."}}
        self.wfile.write(("data: " + json.dumps(error) + "\n\n").encode("utf-8"))
        self.wfile.flush()

    def _pipe_responses_stream(self, req):
        """Forward upstream Responses SSE line by line (no buffering), restoring tool names."""
        try:
            resp, err = self._open_stream(req)
        except Exception as e:
            _drop_conn()
            return _send_json(self, 502, {"error": {"message": str(e)}})
        if err:
            return _send_json(self, err[0], err[1])
        self._sse_headers()
        terminal = None
        try:
            for ev in self._iter_sse(resp):
                _fix_function_names(ev)
                etype = ev.get("type", "")
                if etype in ("response.failed", "error"):
                    raise RuntimeError("Muse upstream failed")
                if etype in ("response.completed", "response.incomplete"):
                    terminal = ev.get("response") or {}
                    _response_finish(terminal)
                out = ""
                if etype:
                    out += "event: " + etype + "\n"
                out += "data: " + json.dumps(ev, ensure_ascii=False) + "\n\n"
                self.wfile.write(out.encode("utf-8"))
                self.wfile.flush()
                if terminal is not None:
                    break
            if terminal is None:
                raise RuntimeError("Muse stream ended without a terminal response")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            print("muse responses stream error: %s" % type(e).__name__, flush=True)
            try:
                self._sse_error()
            except (OSError, ValueError):
                pass
        finally:
            _drop_conn()
        return

    def _stream_chat(self, payload, model):
        """Translate each response segment; finish on its terminal event, not EOF."""
        payload = dict(payload, stream=True)
        try:
            resp, err = self._open_stream(payload)
        except Exception:
            _drop_conn()
            return self._fake_stream_chat(payload, model)
        if err:
            return _send_json(self, err[0], err[1])
        cid = "chatcmpl-muse-%d" % time.time_ns()
        created = int(time.time())

        def chunk(delta, finish=None, usage=None):
            obj = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": model,
                   "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            if usage is not None:
                obj["usage"] = usage
            self.wfile.write(("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()

        self._sse_headers()
        usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
        had_tools = False
        try:
            chunk({"role": "assistant"})
            for segment in range(MAX_CONTINUATIONS + 1):
                terminal = None
                pending_tools = []
                sent_text = False
                sent_refusal = False
                for ev in self._iter_sse(resp):
                    etype = ev.get("type", "")
                    if etype == "response.output_text.delta":
                        d = ev.get("delta")
                        if d:
                            sent_text = True
                            chunk({"content": d})
                    elif etype == "response.refusal.delta":
                        if ev.get("delta"):
                            sent_refusal = True
                            chunk({"refusal": ev["delta"]})
                    elif etype == "response.output_item.done":
                        item = ev.get("item") or {}
                        if item.get("type") == "function_call":
                            pending_tools.append(item)
                    elif etype in ("response.failed", "error"):
                        raise RuntimeError("Muse upstream failed")
                    elif etype in ("response.completed", "response.incomplete"):
                        terminal = ev.get("response") or {}
                        _response_finish(terminal)
                        break
                # Terminal frames are authoritative; upstream may keep SSE open afterwards.
                _drop_conn()
                if terminal is None:
                    raise RuntimeError("Muse stream ended without a terminal response")
                u = terminal.get("usage") or {}
                for key, upstream_key in (("prompt_tokens", "input_tokens"),
                                           ("completion_tokens", "output_tokens"),
                                           ("total_tokens", "total_tokens")):
                    usage[key] += u.get(upstream_key, 0)
                output = terminal.get("output") or []
                tools = [i for i in output if i.get("type") == "function_call"] or pending_tools
                message = responses_to_chat(terminal, model)["choices"][0]["message"]
                if not sent_text and message.get("content"):
                    chunk({"content": message["content"]})
                if not sent_refusal and message.get("refusal"):
                    chunk({"refusal": message["refusal"]})
                if message.get("refusal") or sent_refusal:
                    tools = []
                if terminal.get("status") == "completed":
                    for index, item in enumerate(tools):
                        if item.get("status") not in (None, "completed"):
                            raise RuntimeError("Muse completed response has an incomplete tool call")
                        had_tools = True
                        chunk({"tool_calls": [{"index": index,
                            "id": item.get("call_id") or item.get("id"), "type": "function",
                            "function": {"name": _restore_tool(item.get("name")),
                                         "arguments": item.get("arguments", "{}")}}]})
                if (terminal.get("status") == "incomplete"
                        and (terminal.get("incomplete_details") or {}).get("reason") == "max_output_tokens"
                        and not tools and not sent_refusal and not message.get("refusal")
                        and segment < MAX_CONTINUATIONS):
                    previous_id = terminal.get("id")
                    if not previous_id:
                        raise RuntimeError("Muse continuation missing response ID")
                    cont = dict(payload, previous_response_id=previous_id, input=CONTINUATION_PROMPT)
                    resp, err = self._open_stream(cont)
                    if err:
                        raise RuntimeError("Muse continuation upstream HTTP %s" % err[0])
                    continue
                break
            chunk({}, finish=_response_finish(terminal, had_tools), usage=usage)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            print("muse stream error: %s" % type(e).__name__, flush=True)
            try:
                self._sse_error()
            except (OSError, ValueError):
                pass
        finally:
            _drop_conn()
        return

    def _fake_stream_chat(self, payload, model):
        """Buffered upstream (stream:false), then synthetic SSE. Kill-switch /
        fallback path for stream:true requests."""
        payload = dict(payload)
        payload["stream"] = False
        try:
            status, upstream_resp = _upstream_with_continuation(payload)
        except Exception as e:
            return _send_json(self, 502, {"error": {"message": str(e)}})
        if status != 200:
            return _send_json(self, status, upstream_resp)
        obj = responses_to_chat(upstream_resp, model)
        cid = obj.get("id", "chatcmpl-muse")
        created = obj.get("created", int(time.time()))
        choice = (obj.get("choices") or [{}])[0]
        msg = choice.get("message") or {}
        tcs = msg.get("tool_calls") or []

        def chunk(delta, finish=None):
            self.wfile.write(("data: " + json.dumps(
                {"id": cid, "object": "chat.completion.chunk", "created": created,
                 "model": model, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]},
                ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.flush()

        self._sse_headers()
        chunk({"role": "assistant"})
        if msg.get("content"):
            chunk({"content": msg["content"]})
        if msg.get("refusal"):
            chunk({"refusal": msg["refusal"]})
        for i, tc in enumerate(tcs):
            fn = tc.get("function") or {}
            chunk({"tool_calls": [{"index": i, "id": tc.get("id"), "type": "function",
                                   "function": {"name": fn.get("name"), "arguments": fn.get("arguments", "{}")}}]})
        chunk({}, finish=choice.get("finish_reason") or ("tool_calls" if tcs else "stop"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def _handle_chat(self):
        req = self._read_json_body()
        if "__error__" in req:
            return _send_json(self, 400, {"error": {"message": req["__error__"]}})

        stream = bool(req.get("stream", False))
        model = req.get("model") or "muse-spark-1.3"

        try:
            upstream_payload = chat_to_responses(req)
        except (TypeError, ValueError) as e:
            return _send_json(self, 400, {"error": {"message": str(e)}})

        if stream:
            if STREAM_PASSTHROUGH:
                return self._stream_chat(upstream_payload, model)
            return self._fake_stream_chat(upstream_payload, model)

        try:
            status, upstream_resp = _upstream_with_continuation(upstream_payload)
        except Exception as e:
            try:
                os.makedirs(os.path.dirname(ERROR_DUMP), exist_ok=True)
                with open(ERROR_DUMP, "w", encoding="utf-8") as f:
                    json.dump({"error": str(e), "request": req}, f, ensure_ascii=False, indent=2)
            except Exception:
                pass
            return _send_json(self, 502, {"error": {"message": str(e)}})

        if status != 200:
            # Pass upstream status through (429, 400, 403 ...) unchanged.
            return _send_json(self, status, upstream_resp)

        chat_resp = responses_to_chat(upstream_resp, model)

        return _send_json(self, 200, chat_resp)

    def log_message(self, *_):
        return


def main():
    httpd = http.server.ThreadingHTTPServer((HOST, PORT), MuseHandler)
    print("muse router listening on %s:%d -> %s" % (HOST, PORT, BASE_URL), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
