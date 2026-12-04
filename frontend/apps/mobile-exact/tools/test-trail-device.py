#!/usr/bin/env python3
"""Exclusive iOS simulator. From mobile-exact after standalone install:
TRAIL_EVIDENCE=/new/output EXACT_SIM=... python3 tools/test-trail-device.py
Expects an empty New tab. Only loopback fixtures; restores trail and recent files
while terminated. Never uninstalls, resets the simulator or writes account state.
"""

import json
import os
import re
import signal
import subprocess as sp
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit, parse_qs

D = Path(os.environ["TRAIL_EVIDENCE"])
D.mkdir(parents=True, exist_ok=False)
SIM = os.environ["EXACT_SIM"]
APP = "media.hyper.seed"


def sim(*args, check=True):
    return sp.run(["xcrun", "simctl", *args], text=True, capture_output=True, check=check).stdout.strip()


def device(*args):
    print("UI", *args, flush=True)
    return sp.check_output(
        [
            "agent-device",
            *args,
            "--platform",
            "ios",
            "--udid",
            SIM,
            "--session",
            "trail-device-" + str(os.getpid()),
        ],
        text=True,
        timeout=90,
    )


def snap(name):
    tree = device("snapshot", "-i")
    (D / (name + ".ax")).write_text(tree)
    sim("io", SIM, "screenshot", str(D / (name + ".png")))
    return tree


def press(name):
    device("press", 'role=button label="' + name + '"', "--settle")


def click(name):
    device("find", "text", name, "click", "--first")


def wait(name):
    device("wait", "text", name, "15000")


def address(url, web=False):
    press("Address and controls")
    wait("Web address or Seed link")
    device("fill", "role=text-field", url, "--settle")
    if web:
        click("Browse as web page")
    else:
        device("press", 'role=cell label="Open"', "--settle")


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        u = urlsplit(self.path)
        key = parse_qs(u.query).get("id", [""])[0].split("/")[-1]
        if u.path == "/launch.html":
            self.send_response(302)
            self.send_header("Location", final)
            self.end_headers()
            return
        if u.path == "/guest.html":
            body = b'<meta name="viewport" content="width=device-width"><title>https://not-the-origin.test</title><h1>Loopback guest</h1><p id="url"></p><script>url.textContent=location.href</script>'
            typ = "text/html"
        else:
            if u.path == "/hm/api/config":
                value = {"registeredAccountUid": "trail-fixture"}
            elif u.path == "/api/Resource" and key in titles:
                value = {
                    "json": {
                        "type": "document",
                        "document": {
                            "metadata": {"name": titles[key]},
                            "authors": [],
                            "content": [
                                {
                                    "block": {
                                        "id": f"row{i}",
                                        "type": "Paragraph",
                                        "text": f"{key.upper()} marker {i:02}: synthetic trail paragraph.",
                                    }
                                }
                                for i in range(80 if key == "alpha" else 3)
                            ],
                        },
                    }
                }
            elif u.path == "/api/ListComments":
                value = {"json": {"comments": [], "authors": {}}}
            elif u.path == "/api/Query":
                value = {"json": {"results": []}}
            else:
                self.send_error(404)
                return
            body = json.dumps(value).encode()
            typ = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", typ)
        self.end_headers()
        self.wfile.write(body)


def serve(stack):
    s = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    Thread(target=s.serve_forever, daemon=True).start()
    stack.callback(s.server_close)
    stack.callback(s.shutdown)
    return "http://127.0.0.1:" + str(s.server_port)


def data(name):
    raw = trail.read_bytes()
    (D / (name + ".json")).write_bytes(raw)
    return json.loads(raw)


def web(name):
    wait("Loopback guest")
    label = "Web address: Not secure · " + other
    wait(label)
    tree = snap(name)
    assert label + '"' in tree and re.search(r'\[button\] "Share"$', tree, re.M), tree
    wait(final)


def check_doc(key):
    wait(titles[key])
    wait(key.upper() + " marker 00")


def markers(tree):
    return set(re.findall(r"ALPHA marker (\d+)", tree))


def stop_record(proc):
    if proc.poll() is None:
        proc.send_signal(signal.SIGINT)
        proc.wait(timeout=20)


titles = {"alpha": "Trail Alpha", "beta": "Trail Beta", "other": "Independent notes"}
with ExitStack() as stack:
    seed, other = serve(stack), serve(stack)
    a, b, c = [seed + "/" + k + "?via=seed%2F" + k + "#block-" + k for k in titles]
    req = seed + "/launch.html?via=web#request"
    final = other + "/guest.html?x=a%2Fb#retained"
    root = Path(sim("get_app_container", SIM, APP, "data")) / "Library/Application Support"
    trail = root / "exact" / APP / "data/read-trails.json"
    if trail.exists():
        raise RuntimeError("Refusing to replace existing trails; use an empty test installation")

    def cleanup():
        # Secret-backed recents are removed only through the visible UI, never keychain/file surgery.
        trail.unlink(missing_ok=True)
        try:
            device("open", APP, "--foreground")
            wait("Enter a Seed or web address")
            if "Clear recent visits" in device("snapshot", "-i"):
                click("Clear recent visits")
            wait("Pages you successfully open appear here.")
            snap("cleaned")
        finally:
            device("close")
            sim("terminate", SIM, APP, check=False)

    def clean_after_session():
        device("close")
        sim("terminate", SIM, APP, check=False)
        cleanup()

    stack.callback(sim, "terminate", SIM, APP, check=False)

    try:
        device("open", APP, "--foreground")
        wait("Tabs, 1 open")
        baseline = snap("startup")
        assert "Pages you successfully open appear here." in baseline, (
            "Require empty recents on dedicated simulator"
        )
        # Run after the original session is closed and the process is terminated.
        stack.callback(clean_after_session)
        address(a)
        check_doc("alpha")
        snap("alpha-top")
        device("scroll", "down", "0.7", "--settle")
        time.sleep(1)
        t = snap("alpha-scrolled")
        before = markers(t)
        first = data("alpha-position")["tabs"][0]["entries"][0]
        y = (first["position"] or {}).get("y", 0)
        assert y > 100 and before and "00" not in before, (y, before)
        address(req, True)
        web("guest-first")
        address(b)
        check_doc("beta")
        press("Back")
        web("guest-back")
        press("Back")
        wait(titles["alpha"])
        time.sleep(1)
        t = snap("alpha-back")
        assert before == markers(t) and "00" not in markers(t), (before, markers(t))
        press("Forward")
        web("guest-forward")
        press("Forward")
        check_doc("beta")
        press("Back")
        web("guest-before-switch")
        press("Tabs, 1 open")
        click("New tab")
        wait("Tabs, 2 open")
        address(c)
        check_doc("other")
        t = snap("second-tab")
        assert '[button] "Back" [disabled]' in t and '[button] "Forward" [disabled]' in t
        p = data("pre-terminate")
        one, two = p["tabs"]
        assert (one["cursor"], two["cursor"], p["selectedTabId"]) == (1, 0, two["id"])
        entries = one["entries"] + two["entries"]
        assert [e["requested"]["url"] for e in entries] == [a, req, b, c]
        assert [e["committed"]["url"] for e in entries] == [a, final, b, c]
        assert [e["committed"]["kind"] for e in entries] == ["seed", "web", "seed", "seed"]
        assert [e["committed"]["server"] for e in entries] == [seed, "", seed, seed]
        print("PASS two independent histories and exact requested/committed addresses", flush=True)
        recorder = sp.Popen(["xcrun", "simctl", "io", SIM, "recordVideo", "--codec=h264", str(D / "relaunch.mp4")])
        stack.callback(stop_record, recorder)
        sim("terminate", SIM, APP)
        frozen = trail.read_bytes()
        (D / "terminated.json").write_bytes(frozen)
        print("simctl launch:", sim("launch", SIM, APP), flush=True)
        wait(titles["other"])
        time.sleep(1)
        snap("relaunched")
        data("after-relaunch")
        assert frozen == (D / "pre-terminate.json").read_bytes()
        # decodeTrails reconstructs each tab as {id, entries, cursor}. One fresh
        # loading intent consumes one ID. Require every other serialized byte.
        expected = json.loads(frozen)
        expected["nextId"] += 1
        expected["tabs"] = [{k: tab[k] for k in ("id", "entries", "cursor")} for tab in expected["tabs"]]
        expected_bytes = json.dumps(expected, separators=(",", ":"), ensure_ascii=False).encode()
        assert trail.read_bytes() == expected_bytes
        press("Tabs, 2 open")
        snap("tab-picker")
        click(final)
        web("resumed-web")
        press("Forward")
        check_doc("beta")
        snap("beta-forward")
        stop_record(recorder)
        print(
            "PASS standalone terminate/relaunch: exact decoded bytes and new intent counter; other tab still at web, Forward → Beta",
            flush=True,
        )
    except BaseException:
        snap("failure")
        if trail.exists():
            data("failure")
        raise
