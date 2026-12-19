#!/usr/bin/env python3
"""Independent private-stdio JSON-RPC client. Uses a local scripted provider only."""

import argparse
import json
import subprocess
from pathlib import Path


MAX_FRAME = 8 * 1024 * 1024
READ_METHODS = {
    "core.hello", "core.getChatPage", "core.getValuePage", "listChatSummaries",
    "getChat", "layout", "chatPreviews", "listSkills", "toolActivity", "toolDetail",
    "routes", "routeCooldowns", "providerStatus", "getSettings",
}


def validate_hello(hello):
    version = hello.get("version") if isinstance(hello, dict) else None
    if (
        not isinstance(version, dict)
        or type(version.get("major")) is not int or version["major"] != 1
        or type(version.get("minor")) is not int or version["minor"] != 0
        or not isinstance(hello.get("instanceId"), str) or not hello["instanceId"]
        or not isinstance(hello.get("capabilities"), list)
        or not all(isinstance(method, str) for method in hello["capabilities"])
    ):
        raise RuntimeError("VERSION_UNSUPPORTED: Unsupported Core protocol")


class Core:
    def __init__(self, launcher, profile):
        self.child = subprocess.Popen(
            [str(launcher), "--profile", str(profile)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        self.closed = False
        self.next_id = 1
        self.sequence = 0
        self.instance = None
        try:
            hello = self.request("core.hello", {"major": 1, "minor": 0})
            validate_hello(hello)
            self.instance = hello["instanceId"]
        except BaseException:
            self.close()
            raise

    def request(self, method, *params, on_event=lambda event: None):
        result = self._request(method, *params, on_event=on_event)
        if isinstance(result, dict) and result.get("pagedValue"):
            for attempt in range(4):
                try:
                    cursor, fragments = None, []
                    while True:
                        page = self._request("core.getValuePage", result["method"], cursor, on_event=on_event)
                        fragments.append(page["fragment"])
                        cursor = page["next"]
                        if cursor is None:
                            return json.loads("".join(fragments))
                except RuntimeError as error:
                    if self.closed and method not in READ_METHODS:
                        raise RuntimeError("OUTCOME_UNKNOWN: Connection lost. Reconnect and check saved state before trying again.") from error
                    if self.closed or "RESYNC_REQUIRED" not in str(error) or attempt == 3:
                        raise
        if isinstance(result, dict) and result.get("paged"):
            chat_id = result["chatId"]
            for attempt in range(4):
                changes = []
                dirty = [False]
                def record(event):
                    if event.get("chatId") == chat_id:
                        if len(changes) >= 1024 or sum(len(e.get("delta", "")) for e in changes) + len(event.get("delta", "")) > MAX_FRAME:
                            dirty[0] = True
                        else:
                            changes.append(event)
                    on_event(event)
                try:
                    cursor, header, metadata, messages = None, [], [], []
                    while True:
                        page = self._request("core.getChatPage", chat_id, cursor, on_event=record)
                        if "headerFragment" in page:
                            header.append(page["headerFragment"])
                        if "metadataFragment" in page:
                            metadata.append(page["metadataFragment"])
                        for entry in page["entries"]:
                            if entry["offset"] == 0:
                                message = json.loads("".join(metadata))
                                metadata = []
                                if message["id"] != entry["messageId"]:
                                    raise RuntimeError("RESYNC_REQUIRED: message changed")
                                message["content"] = entry["text"]
                                messages.append(message)
                            else:
                                message = messages[-1]
                                if message["id"] != entry["messageId"] or len(message["content"].encode("utf-16-le")) // 2 != entry["offset"]:
                                    raise RuntimeError("RESYNC_REQUIRED: message changed")
                                message["content"] += entry["text"]
                        cursor = page["next"]
                        if cursor is None:
                            break
                    if dirty[0]:
                        raise RuntimeError("RESYNC_REQUIRED: too many changes")
                    for event in changes:
                        if event.get("type") != "delta" or "offset" not in event or not event.get("delta"):
                            raise RuntimeError("RESYNC_REQUIRED: chat changed")
                        message = next((m for m in messages if m["id"] == event.get("messageId")), None)
                        if message is None:
                            raise RuntimeError("RESYNC_REQUIRED: chat changed")
                        content = message["content"].encode("utf-16-le")
                        delta = event["delta"].encode("utf-16-le")
                        offset = event["offset"] * 2
                        if offset > len(content) or content[offset:offset + min(len(delta), len(content) - offset)] != delta[:max(0, len(content) - offset)]:
                            raise RuntimeError("RESYNC_REQUIRED: chat changed")
                        if offset + len(delta) > len(content):
                            message["content"] = (content + delta[len(content) - offset:]).decode("utf-16-le")
                    chat = json.loads("".join(header))
                    chat["messages"] = messages
                    if result.get("queued"):
                        chat["queued"] = True
                    return chat
                except RuntimeError as error:
                    if self.closed and method not in READ_METHODS:
                        raise RuntimeError("OUTCOME_UNKNOWN: Connection lost. Reconnect and check saved state before trying again.") from error
                    if self.closed or "RESYNC_REQUIRED" not in str(error) or attempt == 3:
                        raise
        return result

    def _lost(self, method, cause=None):
        self.close()
        code = "RESYNC_REQUIRED" if method in READ_METHODS else "OUTCOME_UNKNOWN"
        raise RuntimeError(f"{code}: Connection lost. Reconnect and check saved state before trying again.") from cause

    def _request(self, method, *params, on_event=lambda event: None):
        if self.closed:
            raise RuntimeError("RESYNC_REQUIRED: Reconnect and read saved state before making another request.")
        request_id = self.next_id
        self.next_id += 1
        message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        frame = json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode() + b"\n"
        if len(frame) > MAX_FRAME:
            raise ValueError("PAYLOAD_TOO_LARGE: Request too large")
        try:
            self.child.stdin.write(frame)
            self.child.stdin.flush()
        except (OSError, ValueError) as error:
            self._lost(method, error)
        # A model turn may take minutes; do not impose a short request timeout on send.
        while True:
            try:
                frame = self.child.stdout.readline(MAX_FRAME + 1)
                if not frame or len(frame) > MAX_FRAME or not frame.endswith(b"\n"):
                    self._lost(method)
                message = json.loads(frame)
                if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                    self._lost(method)
                if message.get("method") == "core.change":
                    notification = message.get("params")
                    if not isinstance(notification, dict):
                        self._lost(method)
                    sequence = notification.get("sequence")
                    if (
                        self.instance is None or notification.get("instanceId") != self.instance
                        or type(sequence) is not int or sequence != self.sequence + 1
                        or not isinstance(notification.get("event"), dict)
                    ):
                        self._lost(method)
                    self.sequence = sequence
                    try:
                        on_event(notification["event"])
                    except BaseException as error:
                        self._lost(method, error)
                    continue
                if type(message.get("id")) is not int or message["id"] != request_id:
                    self._lost(method)
                if "error" in message:
                    error = message["error"]
                    if not isinstance(error, dict) or not isinstance(error.get("data"), dict):
                        self._lost(method)
                    raise RuntimeError(f"{error['data'].get('code', error.get('code'))}: {error.get('message')}")
                if "result" not in message:
                    self._lost(method)
                return message["result"]
            except (OSError, ValueError, UnicodeError) as error:
                self._lost(method, error)

    def close(self):
        self.closed = True
        if self.child.stdin and not self.child.stdin.closed:
            try:
                self.child.stdin.close()
            except OSError:
                pass
        try:
            self.child.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
        finally:
            if self.child.stdout:
                self.child.stdout.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("launcher", type=Path, help="Absolute path to packed jai-core-fixture executable")
    parser.add_argument("profile", type=Path, help="Independent temporary profile")
    args = parser.parse_args()
    if not args.launcher.is_absolute() or not args.profile.is_absolute():
        parser.error("Both paths must be absolute")
    with Core(args.launcher, args.profile) as core:
        chat = core.request("createChat")
        streamed = []

        def stream(event):
            if event.get("chatId") == chat["id"] and event.get("delta"):
                streamed.append(event["delta"])
                print(event["delta"], end="", flush=True)

        core.request("send", chat["id"], "Hello from Python", on_event=stream)
        saved = core.request("getChat", chat["id"])
        assert streamed and len(saved["messages"]) >= 2
        print("\nSaved", len(saved["messages"]), "messages")
    with Core(args.launcher, args.profile) as core:
        reloaded = core.request("getChat", chat["id"])
        assert [(m["id"], m["content"]) for m in saved["messages"]] == [(m["id"], m["content"]) for m in reloaded["messages"]]
        print("Reloaded the same conversation after restarting Core.")


if __name__ == "__main__":
    main()
