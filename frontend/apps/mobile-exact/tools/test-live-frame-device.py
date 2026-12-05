#!/usr/bin/env python3
"""Regression for the live WKWebView, using native controls and real HTTP requests.

On an exclusive, empty simulator with the standalone app installed:
  EXACT_SIM=... TRAIL_EVIDENCE=/new/directory python3 tools/test-live-frame-device.py
Needs xcrun and agent-device. Nothing is installed or reset. Each case checks the
empty baseline before taking ownership of its trail and clearing its own recents.
"""
import json
import os
import re
import subprocess
import time
import traceback
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread

SIM = os.environ['EXACT_SIM']
APP = 'media.hyper.seed'
OUT = Path(os.environ['TRAIL_EVIDENCE'])
EMPTY = 'Pages you successfully open appear here.'
NO_PINS = 'Open a Seed site, then pin its address here.'
START = '/wizard?entry=a%2Fb#start'
STEP = '/client-only?step=a%2Fb#draft'
RETRY = '/recovery?attempt=a%2Fb#recovered'
DRAFT = 'My draft: amber cobalt'


def sim(*args, check=True):
    return subprocess.run(['xcrun', 'simctl', *args], check=check, capture_output=True, text=True).stdout.strip()


def device(*args):
    print('UI', *args, flush=True)
    return subprocess.check_output(['agent-device', *args, '--platform', 'ios', '--udid', SIM,
                                    '--session', f'live-frame-{os.getpid()}'], text=True, timeout=90)


def wait(text):
    device('wait', 'text', text, '15000')


def press(name):
    device('press', f'role=button label="{name}"', '--settle')


def click(text):
    device('find', 'text', text, 'click', '--first')


def browse(url):
    press('Address and controls')
    wait('Web address or Seed link')
    device('fill', 'role=text-field', url, '--settle')
    click('Browse as web page')


def snap(name):
    tree = device('snapshot', '-i')
    (out / (name + '.ax')).write_text(tree)
    sim('io', SIM, 'screenshot', str(out / (name + '.png')))
    if trail.exists():
        (out / (name + '.json')).write_bytes(trail.read_bytes())
    return tree


def history(name, urls, cursor):
    state = json.loads((out / (name + '.json')).read_bytes())
    tab, = state['tabs']
    assert tab['id'] == state['selectedTabId'] and tab['cursor'] == cursor, state
    for key in ['requested', 'committed']:
        assert [e[key] for e in tab['entries']] == [dict(kind='web', url=u, server='') for u in urls], state


def authority(tree, origin):
    assert re.search(r'\[other\] "Web address: Not secure · ' + re.escape(origin) + r'"$', tree, re.M), tree
    assert re.search(r'\[button\] "Share"$', tree, re.M), tree


# User composes two words in a DOM-only draft using real AX taps. Neither URL
# nor history.state stores the draft. Popstate only renders the active step.
WIZARD = '''<meta name="viewport" content="width=device-width"><title>Not the authority</title>
<h1 id="heading">Step one</h1><p id="draft">My draft:</p>
<button onclick="draft.textContent+=' amber'">Add amber</button>
<button onclick="draft.textContent+=' cobalt'">Add cobalt</button>
<button onclick="history.pushState({},'', 'STEP');render()">Next step</button>
<script>function render(){heading.textContent=location.pathname=='/wizard'?'Step one':'Step two'}
addEventListener('popstate',render)</script>'''.replace('STEP', STEP)


class Site:
    def __init__(self, stack, reply):
        self.gets = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(handler):
                self.gets.append(handler.path)
                print('GET', self.origin, handler.path, flush=True)
                body = reply(handler.path)
                if body is None:
                    handler.close_connection = True  # fail before any response headers
                    return
                if body is False:
                    handler.send_error(404)
                    return
                handler.send_response(200)
                handler.send_header('Content-Type', 'text/html; charset=utf-8')
                handler.send_header('Cache-Control', 'no-store')
                handler.end_headers()
                handler.wfile.write(body.encode())
        srv = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.origin = f'http://127.0.0.1:{srv.server_port}'
        thread = Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        stack.callback(srv.server_close)
        stack.callback(thread.join)
        stack.callback(srv.shutdown)


def wizard(stack):
    site = Site(stack, lambda path: WIZARD if path == START.split('#')[0] else False)
    urls = [site.origin + path for path in [START, STEP]]
    browse(urls[0]); wait('Step one')
    click('Add amber'); click('Add cobalt'); wait(DRAFT)
    authority(snap('draft'), site.origin)
    initial = list(site.gets)
    for name, action, heading, cursor in [('pushed', lambda: click('Next step'), 'Step two', 1),
                                          ('back', lambda: press('Back'), 'Step one', 0),
                                          ('forward', lambda: press('Forward'), 'Step two', 1)]:
        action()
        time.sleep(1)  # let queued trail writes and accidental remounts become visible
        tree = snap(name)
        assert site.gets == initial, f'{name}: unexpected GETs: {site.gets[len(initial):]}'
        assert heading in tree and DRAFT in tree, tree
        authority(tree, site.origin)
        history(name, urls, cursor)
        print('PASS', name, '0 GET; DOM draft intact; exact native authority, cursor and URLs')


def recovery(stack):
    online, release = Event(), Event()
    successful = []
    def reply(path):
        if path != RETRY.split('#')[0]:
            return False
        if not online.is_set():
            return None
        assert release.wait(45), 'retry response never released'
        successful.append(path)
        return '<h1>Recovered guest</h1>'
    recovered = Site(stack, reply)
    stack.callback(release.set)
    target = recovered.origin + RETRY
    launch = Site(stack, lambda p: f'<a href="{target}">Later link</a>' if p == '/previous' else False)
    prev = launch.origin + '/previous'
    browse(prev); wait('Later link'); authority(snap('previous'), launch.origin)
    click('Later link'); wait('Web address: Couldn’t load the web page.')
    tree = snap('failed-link')
    assert '[button] "Share" [disabled]' in tree and recovered.gets == [RETRY.split('#')[0]] * len(recovered.gets) and recovered.gets, tree
    online.set(); press('Retry')
    wait('Web address: Opening web page…')
    assert '[button] "Share" [disabled]' in snap('retry-pending')
    release.set(); wait('Recovered guest'); time.sleep(1)
    tree = snap('recovered')
    authority(tree, recovered.origin)
    assert successful == [RETRY.split('#')[0]], f'successful retry GETs: {successful}'
    history('recovered', [prev, target], 1)
    print('PASS exactly one successful GET; later-link retry persisted full address')


def run(case):
    global out
    out = OUT / case.__name__
    out.mkdir()
    if trail.exists():
        raise RuntimeError('Refusing nonempty trail baseline')
    owned = False
    try:
        device('open', APP, '--foreground'); wait('Enter a Seed or web address')
        tree = snap('baseline')
        assert EMPTY in tree and NO_PINS in tree and 'Tabs, 1 open' in tree, tree
        owned = True
        with ExitStack() as stack:
            case(stack)
    except BaseException:
        snap('failure')
        raise
    finally:
        try:
            device('close')
        finally:
            sim('terminate', SIM, APP, check=False)
        if owned:
            trail.unlink(missing_ok=True)
            try:
                device('open', APP, '--foreground'); wait('Enter a Seed or web address')
                if EMPTY not in device('snapshot', '-i'):
                    click('Clear recent visits'); wait(EMPTY)
                tree = snap('cleaned')
                assert EMPTY in tree and NO_PINS in tree and not trail.exists(), tree
            finally:
                try:
                    device('close')
                finally:
                    sim('terminate', SIM, APP, check=False)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=False)
    trail = Path(sim('get_app_container', SIM, APP, 'data')) / 'Library/Application Support/exact' / APP / 'data/read-trails.json'
    failures = []
    for case in [wizard, recovery]:
        try:
            run(case)
        except Exception:
            traceback.print_exc()
            failures.append(case.__name__)
    print('Failed cases:', failures)
    raise SystemExit(bool(failures))
