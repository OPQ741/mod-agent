#!/usr/bin/env python3
"""Windows 真实 PTY 驱动（可选依赖 pywinpty）。

由 scripts/verify/verify-tui-pty.mjs 调用：读取一个 JSON 配置，分配真实伪终端，
按步骤发送键盘输入并等待屏幕文本出现，最后把原始输出和结果写回文件。
这里不解释终端画面，断言统一由 Node 侧对 tee 下来的应用帧完成。

依赖：pip install pywinpty（可用 MOD_AGENT_PTY_PYTHONPATH 指定额外模块目录）。
"""
import json
import os
import re
import sys
import threading
import time

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # noqa: BLE001
    pass

RESULT_PREFIX = "MOD_PTY_RESULT "

# CSI / OSC / 其它两字节转义序列；只用于等待文本时做宽松的屏幕纯文本近似。
ANSI_RE = re.compile(
    r"\x1b\][^\x07]*(?:\x07|\x1b\\)"
    r"|\x1b\[[0-?]*[ -/]*[@-~]"
    r"|\x1b[@-_]"
)


def strip_ansi(text):
    return ANSI_RE.sub("", text)


def emit_result(payload):
    print(RESULT_PREFIX + json.dumps(payload, ensure_ascii=False), flush=True)


def main():
    if len(sys.argv) != 2:
        emit_result({"ok": False, "error": "usage: pty-windows-driver.py <config.json>"})
        return 1

    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        config = json.load(handle)

    try:
        from winpty import PtyProcess
    except Exception as exc:  # noqa: BLE001 - 需要把缺依赖原因原样带回 Node
        emit_result({"ok": False, "error": "pywinpty unavailable: %s" % exc})
        return 2

    raw_chunks = []
    raw_lock = threading.Lock()
    eof_event = threading.Event()
    reader_error = []

    try:
        proc = PtyProcess.spawn(
            config["command"],
            cwd=config["cwd"],
            env=config["env"],
            dimensions=(config["rows"], config["cols"]),
        )
    except Exception as exc:  # noqa: BLE001
        emit_result({"ok": False, "error": "spawn failed: %s" % exc})
        return 2

    def reader():
        while True:
            try:
                data = proc.read(65536)
            except (EOFError, OSError):
                break
            except Exception as exc:  # noqa: BLE001
                reader_error.append(str(exc))
                break
            if not data:
                break
            if isinstance(data, bytes):
                text = data.decode("utf-8", "replace")
            else:
                text = data
            with raw_lock:
                raw_chunks.append(text)
        eof_event.set()

    threading.Thread(target=reader, daemon=True).start()

    def current_raw():
        with raw_lock:
            return "".join(raw_chunks)

    def wait_for(step):
        contains = step.get("contains") or []
        any_of = step.get("containsAny") or []
        if isinstance(contains, str):
            contains = [contains]
        if isinstance(any_of, str):
            any_of = [any_of]
        deadline = time.time() + step.get("timeoutMs", 30000) / 1000.0
        while time.time() < deadline:
            plain = strip_ansi(current_raw())
            all_ok = all(item in plain for item in contains)
            any_ok = (not any_of) or any(item in plain for item in any_of)
            if all_ok and any_ok:
                return None
            if not proc.isalive():
                # 进程退出前再检查一次，避免最后一段输出还没读出来。
                time.sleep(0.15)
                plain = strip_ansi(current_raw())
                all_ok = all(item in plain for item in contains)
                any_ok = (not any_of) or any(item in plain for item in any_of)
                if all_ok and any_ok:
                    return None
                return "process exited while waiting for %s" % step.get("name", "step")
            time.sleep(0.05)
        return "timeout waiting for %s" % step.get("name", "step")

    def type_text(step):
        text = step.get("text", "")
        delay = step.get("delayMs", 18) / 1000.0
        for ch in text:
            proc.write(ch)
            if delay > 0:
                time.sleep(delay)
        if step.get("enter", True):
            time.sleep(0.12)
            proc.write("\r")

    failed = None
    step_reports = []
    for step in config.get("steps", []):
        name = step.get("name", step.get("action", "step"))
        action = step.get("action")
        started = time.time()
        error = None
        if action == "wait":
            error = wait_for(step)
        elif action == "type":
            type_text(step)
        elif action == "sleep":
            time.sleep(step.get("ms", 100) / 1000.0)
        elif action == "wait_exit":
            deadline = time.time() + step.get("timeoutMs", 8000) / 1000.0
            exit_marker = config.get("exitMarker")
            # winpty 的 proc.isalive() 在输出量大时可能不随子进程退出翻转；
            # 以 CLI 进程 exit 事件写出的标记文件作为主判据，reader EOF 作为补充。
            while time.time() < deadline:
                if exit_marker and os.path.exists(exit_marker):
                    break
                if eof_event.is_set() or not proc.isalive():
                    break
                time.sleep(0.05)
            marker_seen = bool(exit_marker and os.path.exists(exit_marker))
            if not marker_seen and not eof_event.is_set() and proc.isalive():
                error = "process still alive after wait_exit"
        else:
            error = "unsupported action: %s" % action
        step_reports.append(
            {
                "name": name,
                "action": action,
                "ok": error is None,
                "elapsedMs": int((time.time() - started) * 1000),
                **({"error": error} if error else {}),
            }
        )
        if error:
            failed = "%s: %s" % (name, error)
            break

    alive = False
    exit_status = None
    reader_eof_at_exit = eof_event.is_set()
    marker_text = None
    marker_code = None
    exit_marker = config.get("exitMarker")
    if exit_marker and os.path.exists(exit_marker):
        try:
            with open(exit_marker, "r", encoding="utf-8") as handle:
                marker_text = handle.read().strip()
            match = re.search(r"(-?\d+)", marker_text)
            if match:
                marker_code = int(match.group(1))
        except OSError:
            marker_text = None
    try:
        pty_alive = proc.isalive()
    except Exception:  # noqa: BLE001
        pty_alive = False
    if marker_code is not None:
        # marker 由 CLI 进程 exit 事件同步写出；winpty 侧 isalive 可能滞后，不采信它。
        exit_status = marker_code
    else:
        alive = pty_alive
    if pty_alive:
        try:
            proc.terminate(force=True)
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.15)
        if marker_code is None:
            try:
                exit_status = proc.exitstatus
            except Exception:  # noqa: BLE001
                exit_status = None
    if marker_code is None:
        try:
            exit_status = proc.exitstatus
        except Exception:  # noqa: BLE001
            pass

    with raw_lock:
        raw_text = "".join(raw_chunks)
    with open(config["rawFile"], "w", encoding="utf-8") as handle:
        handle.write(raw_text)

    result = {
        "ok": failed is None,
        "steps": step_reports,
        "aliveAtEnd": alive,
        "exitStatus": exit_status,
        "ptyAliveAtEnd": pty_alive,
        "readerEof": reader_eof_at_exit,
        **({"exitMarker": marker_text} if marker_text is not None else {}),
        **({"readerError": reader_error[0]} if reader_error else {}),
    }
    if failed:
        result["error"] = failed
    emit_result(result)
    return 0 if failed is None else 1


if __name__ == "__main__":
    sys.exit(main())