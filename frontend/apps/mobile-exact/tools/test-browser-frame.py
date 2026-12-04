#!/usr/bin/env python3
"""Check WKWebView commit in the installed simulator app (not a synthetic frame event).

From mobile-exact, with agent-device on PATH and EXACT_SIM set to an exclusive simulator:
  bun exact.mjs ios --sim "$EXACT_SIM" && python3 tools/test-browser-frame.py
Requires the default reader on launch. Covers cross-origin redirect and failed first
and later loads (including Share while the Retry response is held before headers).
Uses native AX waits because Contract's `clock until state` cannot read component-local
`committed`. Timeout, wrong final authority, disabled Share, or failed Back exits nonzero.
"""
import os
import re
import subprocess
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread


@contextmanager
def fixture(redirect=None, *, path=None, offline=False, response_ready=None, body=None):
    path = path or ('/launch.html' if redirect else '/result.html')
    online = Event()
    if not offline:
        online.set()

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != path:
                self.send_error(404)
                return
            if not online.is_set():
                self.log_message('Drop GET %s before response headers', self.path)
                self.close_connection = True
                return
            if response_ready is not None and not response_ready.wait(30):
                self.send_error(503)
                return
            self.send_response(302 if redirect else 200)
            if redirect:
                self.send_header('Location', redirect)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            if not redirect:
                self.wfile.write(body or b'<title>Frame test</title><h1>Real frame result</h1>')

    with ThreadingHTTPServer(('127.0.0.1', 0), Page) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}', online.set
        finally:
            server.shutdown()
            thread.join()


def device(*args):
    return subprocess.run(['agent-device', *args, '--platform', 'ios', '--udid', os.environ['EXACT_SIM'],
                           '--session', f'browser-frame-{os.getpid()}'], check=True, stdout=subprocess.PIPE,
                          text=True, timeout=120).stdout


def require(tree, pattern):
    if not re.search(pattern, tree, re.MULTILINE):
        raise RuntimeError(f'Expected native node {pattern!r} in:\n{tree}')


def require_reader():
    # XCTest may label the navigation bar after its leading button. Check the
    # actual document title and reader control on both AX backends instead.
    tree = device('snapshot', '-i')
    require(tree, r'\[text\] "Hypermedia"$')
    require(tree, r'\[button\] "Open site"$')


@contextmanager
def reader_session():
    device('open', 'media.hyper.seed', '--foreground', '--relaunch')
    try:
        device('wait', 'text', 'Hypermedia', '90000')
        require_reader()
        yield
    finally:
        device('close')


def browse(url):
    device('press', 'role=button label="Open site"', '--settle')
    device('fill', 'role=text-field', url, '--settle')
    device('find', 'text', 'Browse as web page', 'click', '--first')


def committed(origin):
    label = 'Web address: Not secure · ' + origin
    device('wait', 'text', label, '30000')
    tree = device('snapshot', '-i')
    require(tree, '"' + re.escape(label) + '"$')
    require(tree, r'\[button\] "Share"$')


def back_to_reader(label='Back to reader'):
    device('press', f'role=button label="{label}"', '--settle')
    device('wait', 'text', 'Open site', '15000')
    require_reader()


def redirect_case():
    with fixture() as (result, _), fixture(result + '/result.html') as (launch, _):
        browse(launch + '/launch.html')
        committed(result)
        back_to_reader()
        print(f'PASS {launch}/launch.html → {result}; Share enabled; Back → Hypermedia')


def retry(origin, go_online, response_ready):
    failure = 'Web address: Couldn’t load the web page.'
    device('wait', 'text', failure, '30000')
    tree = device('snapshot', '-i')
    require(tree, '"' + re.escape(failure) + '"$')
    require(tree, r'\[button\] "Share" \[disabled\]$')
    require(tree, r'\[button\] "Retry"$')
    go_online()
    device('press', 'role=button label="Retry"', '--settle')
    try:
        pending = 'Web address: Opening web page…'
        device('wait', 'text', pending, '15000')
        tree = device('snapshot', '-i')
        require(tree, '"' + re.escape(pending) + '"$')
        require(tree, r'\[button\] "Share" \[disabled\]$')
    finally:
        response_ready.set()
    device('wait', 'text', 'Real frame result', '15000')
    committed(origin)


def recovery(later=False):
    path = '/recovery.html?attempt=same-address'
    ready = Event()
    with fixture(path=path, offline=True, response_ready=ready) as (origin, go_online):
        if later:
            # Reloading the previous page or navigating to the launch URL must fail this case.
            link = f'<a href="{origin}{path}">Next page</a>'.encode()
            with fixture(body=link) as (previous, _):
                browse(previous + '/result.html')
                committed(previous)
                device('find', 'text', 'Next page', 'click', '--first')
                retry(origin, go_online, ready)
                back_to_reader('Return to reader')  # The guest now has history.
        else:
            browse(origin + path)
            retry(origin, go_online, ready)
            back_to_reader()
        print(f'PASS {"later link" if later else "first load"}: {origin}{path} dropped → Retry → same address; Share disabled until commit; returned to Hypermedia')


if __name__ == '__main__':
    with reader_session():
        recovery()
        recovery(later=True)
        redirect_case()
