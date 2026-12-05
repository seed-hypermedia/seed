#!/usr/bin/env python3
"""Real WKWebView + native New tab evidence, using only loopback fixtures.
Run on the exclusively held simulator after `bun exact.mjs ios --sim "$EXACT_SIM"`.
Does not uninstall/reset the app, change servers/identity, or contact hosted fixtures.
Clears only the device-local recent-visit list via its visible UI; restores fixture servers.
"""
import importlib.util
import json
import os
import re
import subprocess
import time
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

spec = importlib.util.spec_from_file_location('frame', Path(__file__).with_name('test-browser-frame.py'))
f = importlib.util.module_from_spec(spec)
spec.loader.exec_module(f)
device = f.device
D = Path.home() / 'read13-evidence' / 'integrated-recents'
D.mkdir(parents=True, exist_ok=True)
release = Event()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path
        if path.startswith('/drop'):
            self.close_connection = True
            return
        if path.startswith('/held'):
            release.wait(45)
        if path.startswith('/launch'):
            self.send_response(302)
            self.send_header('Location', other + '/result.html?redirect=kept#fragment')
            self.end_headers()
            return
        if path.startswith('/hm/api/config'):
            body = {'registeredAccountUid': 'fixture-recents'}
        elif path.startswith('/api/Resource'):
            body = {'json': {'type': 'document', 'document': {'metadata': {'name': 'Synthetic Seed notes'}, 'content': [], 'authors': []}}}
        elif path.startswith('/api/Query'):
            body = {'json': {'results': []}}
        elif path.startswith('/api/ListComments'):
            body = {'json': {'comments': [], 'authors': {}}}
        else:
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            self.wfile.write(b'''<meta name="viewport" content="width=device-width"><title>https://trusted.seed.test</title><h1>Synthetic web fixture</h1><button onclick="history.pushState({},'', '/result.html?state=kept#second');document.querySelector('p').textContent=location.href">Same document visit</button><p></p><a href="/drop.html?failed=excluded">Fail next load</a><script>document.querySelector('p').textContent=location.href;setInterval(()=>document.title='https://trusted.seed.test/'+Date.now(),700)</script>''')
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

servers = [ThreadingHTTPServer(('127.0.0.1', 0), Handler) for _ in range(2)]
origin, other = [f'http://127.0.0.1:{s.server_port}' for s in servers]
for server in servers:
    Thread(target=server.serve_forever, daemon=True).start()

def wait(text): device('wait', 'text', text, '30000')
def click(text): device('find', 'text', text, 'click', '--first')
def snap(name):
    tree = device('snapshot', '-i')
    (D / (name + '.ax')).write_text(tree)
    print(tree, flush=True)
    return tree

def start():
    device('open', 'media.hyper.seed', '--foreground', '--relaunch')
    tree = snap('launched')
    if 'Use browser start page' in tree: click('Use browser start page')
    wait('Enter a Seed or web address')

def clear():
    tree = device('snapshot', '-i')
    if 'Clear recent visits' in tree: click('Clear recent visits')
    wait('Pages you successfully open appear here.')

def open_url(url, web=False):
    click('Enter a Seed or web address')
    wait('Web address or Seed link')
    device('fill', 'role=text-field', url, '--settle')
    if web: click('Browse as web page')
    else: device('press', 'role=cell label="Open"', '--settle')

def close_web():
    device('press', 'role=button label="Return to reader"', '--settle')
    wait('Enter a Seed or web address')

def shot(name):
    subprocess.run(['xcrun', 'simctl', 'io', os.environ['EXACT_SIM'], 'screenshot', str(D / (name + '.png'))], check=True)

try:
    start(); clear(); shot('new-tab-empty')
    seed = origin + '/notes?seed=kept#block'
    open_url(seed)
    wait('Synthetic Seed notes')
    device('back', '--settle')
    wait('Enter a Seed or web address')
    t = snap('seed-recent'); assert seed in t and 'Synthetic Seed notes' in t
    print('PASS Seed successful visit retains full query/fragment', flush=True)
    open_url(origin + '/launch.html', True)
    wait('Synthetic web fixture'); f.committed(other)
    close_web()
    t = snap('redirect-recent'); final = other + '/result.html?redirect=kept#fragment'
    assert final in t and '/launch.html' not in t and 'trusted.seed.test' not in t
    shot('seed-and-web-recents')
    print('PASS native redirect records final URL only; guest title is not a trusted label', flush=True)
    start()
    t = snap('persisted-recents'); assert final in t and seed in t
    click(final + '. Web. ' + final)
    wait('Synthetic web fixture'); wait(final)
    click('Same document visit')
    wait(other + '/result.html?state=kept#second')
    close_web()
    t = snap('same-document-recent'); second = other + '/result.html?state=kept#second'
    assert second in t
    print('PASS full web address reopens after app relaunch; same-document navigation records new exact URL', flush=True)
    click(second + '. Web. ' + second)
    wait('Synthetic web fixture')
    click('Fail next load')
    wait('Web address: Couldn’t load the web page.')
    time.sleep(2)  # Allow late guest title/currententrychange events after failure.
    t = snap('failed-web'); f.require(t, r'\[button\] "Share" \[disabled\]$')
    close_web()
    t = snap('failed-excluded'); assert '/drop.html' not in t
    print('PASS failed navigation is excluded and Share remains disabled', flush=True)
    open_url(origin + '/held.html', True)
    wait('Web address: Opening web page…')
    close_web(); release.set()
    t = snap('abandoned-excluded'); assert '/held.html' not in t
    print('PASS abandoned provisional visit excluded', flush=True)
    shot('validated-recents')
    clear(); start(); t = snap('cleared-after-relaunch')
    assert 'Pages you successfully open appear here.' in t and final not in t and seed not in t
    shot('cleared-after-relaunch')
    print('PASS clear survives real app relaunch', flush=True)
finally:
    release.set()
    for server in servers: server.shutdown(); server.server_close()
    device('close')
