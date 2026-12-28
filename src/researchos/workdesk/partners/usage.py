"""Observe actual provider usage while leaving native protocol bytes intact."""
from __future__ import annotations

import json


class UsageReceipt:
    def __init__(self):
        self.usage = None
        self.message_input = None
        self.response_id = self.actual_model = None
        self.final = False
        self.invalid = False
        self.buffer = b""
        self.frame = []

    def observe(self, data):
        if not isinstance(data, dict):
            self.invalid = True
            return
        kind = data.get("type", "")
        value = data.get("response", data.get("message", data))
        if not isinstance(value, dict):
            value = data
        if value.get("id", value.get("responseId")):
            self.response_id = value.get("id", value.get("responseId"))
        if value.get("model", value.get("modelVersion")):
            self.actual_model = value.get("model", value.get("modelVersion"))
        usage = value.get("usage", value.get("usageMetadata"))
        finished = (kind in {"response.completed", "response.incomplete", "response.failed"}
                    or any(c.get("finish_reason") is not None for c in data.get("choices", []))
                    or any(c.get("finishReason") for c in data.get("candidates", [])))
        if kind == "message_start":
            # Messages reports input at start and cumulative output at delta.
            # Never treat the initial output count as the final receipt.
            self.message_input = usage if isinstance(usage, dict) else {}
        elif kind == "message_delta" and isinstance(usage, dict) and "output_tokens" in usage:
            self.usage = {**(self.message_input or {}), **usage}
        elif finished or (self.final and usage is not None):
            # Chat and Responses snapshots supersede the previous snapshot.
            # A truncated final frame cannot borrow fields from earlier deltas.
            self.usage = usage if isinstance(usage, dict) and usage else None
        if finished or kind == "message_stop":
            self.final = True

    def _frame(self):
        if not self.frame:
            return
        raw = b"\n".join(self.frame)
        self.frame = []
        if raw.strip() == b"[DONE]":
            self.final = True
            return
        try:
            self.observe(json.loads(raw))
        except (ValueError, TypeError, AttributeError):
            self.invalid = True

    def feed_sse(self, block):
        self.buffer += block
        if len(self.buffer) > 32 * 1024 * 1024:
            self.invalid = True
            self.buffer = b""
            return
        while b"\n" in self.buffer:
            raw, self.buffer = self.buffer.split(b"\n", 1)
            raw = raw.rstrip(b"\r")
            if not raw:
                self._frame()
            elif raw.startswith(b"data:"):
                self.frame.append(raw[5:].lstrip(b" "))

    def end_sse(self):
        if self.buffer:
            raw, self.buffer = self.buffer.rstrip(b"\r"), b""
            if raw.startswith(b"data:"):
                self.frame.append(raw[5:].lstrip(b" "))
        self._frame()

    def finish_json(self, raw):
        try:
            # A complete JSON response does not require an SSE finish marker.
            self.final = True
            self.observe(json.loads(raw))
        except (ValueError, TypeError, AttributeError):
            self.invalid = True

    def fields(self):
        complete = self.final and not self.invalid and self.usage is not None
        return {"usage": self.usage if complete else None, "usage_complete": complete,
                "response_id": self.response_id, "actual_model": self.actual_model,
                "usage_source": "UPSTREAM_RECEIPT"}
