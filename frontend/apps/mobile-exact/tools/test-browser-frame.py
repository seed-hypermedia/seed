#!/usr/bin/env python3
"""Check WKWebView commit in the installed simulator app (not a synthetic frame event).

From mobile-exact, with agent-device on PATH and EXACT_SIM set to an exclusive simulator:
  bun exact.mjs ios --sim "$EXACT_SIM" && python3 tools/test-browser-frame.py
Requires the default reader on launch. Launch and commit origins deliberately differ.
Uses native AX waits because Contract's `clock until state` cannot read component-local
`committed`. Timeout, wrong final authority, disabled Share, or failed Back exits nonzero.
"""
import os
import re
import subprocess
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread


@contextmanager
def fixture(redirect=None):
    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != ('/launch.html' if redirect else '/result.html'):
                self.send_error(404)
                return
            self.send_response(302 if redirect else 200)
            if redirect:
                self.send_header('Location', redirect)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            if not redirect:
                self.wfile.write(b'<title>Frame test</title><h1>Real frame result</h1>')

    with ThreadingHTTPServer(('127.0.0.1', 0), Page) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


def device(*args):
    return subprocess.run(['agent-device', *args, '--platform', 'ios', '--udid', os.environ['EXACT_SIM'],
                           '--session', f'browser-frame-{os.getpid()}'], check=True, stdout=subprocess.PIPE,
                          text=True, timeout=90).stdout


def require(tree, pattern):
    if not re.search(pattern, tree, re.MULTILINE):
        raise RuntimeError(f'Expected native node {pattern!r} in:\n{tree}')


def run():
    with fixture() as committed, fixture(committed + '/result.html') as launch:
        label = 'Web address: Not secure · ' + committed
        device('open', 'media.hyper.seed', '--foreground', '--relaunch')
        try:
            device('wait', 'text', 'Hypermedia', '30000')
            reader = r'\[navigation-bar\] "Hypermedia"$'
            require(device('snapshot', '-i'), reader)
            device('press', 'label="Open site"', '--settle')
            device('fill', 'role=text-field', launch + '/launch.html', '--settle')
            device('find', 'text', 'Browse as web page', 'click', '--first')
            device('wait', 'text', label, '30000')
            tree = device('snapshot', '-i')
            require(tree, '"' + re.escape(label) + '"$')
            require(tree, r'\[button\] "Share"$')  # not [disabled]
            device('press', 'label="Back to reader"', '--settle')
            device('wait', 'text', 'Open site', '15000')
            require(device('snapshot', '-i'), reader)
            print(f'PASS {launch}/launch.html → {label}; Share enabled; Back → Hypermedia')
        finally:
            device('close')


if __name__ == '__main__':
    run()
