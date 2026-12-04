#!/usr/bin/env python3
"""Local iOS browser detours. Run on an exclusively owned, booted, identity-free
simulator with the current standalone app installed, empty recents/pins/trail.
EXACT_SIM=<UDID> TRAIL_EVIDENCE=/new/dir python3 -B tools/test-browser-detours-device.py
Optional: --layout-matrix (max Dynamic Type in light/dark; restores preferences),
--managed-agents (explicit Managed agents / Return to browser smoke).
No build, install, reset, identity changes or hosted test fixtures.
"""
import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
ALPHA_TITLE = 'Reader Alpha'
GUEST_TITLE = 'Synthetic guest form'
DRAFT = 'amber cobalt 9471'
FORM = '/guest?source=detour%2Fform'
IDENTITY = 'Identity · No identity selected'
ADDRESS = 'Address and controls'
START = 'Enter a Seed or web address'
SHEET = 'Browser controls'
MAX_SIZE = 'accessibility-extra-extra-extra-large'
UID = 'reader-link-fixture'
TOOLS = Path(__file__).resolve().parent


def require(ok, reason):
    if not ok:
        raise AssertionError(reason)


def write_json(name, data):
    (u.out / (name + '.json')).write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')


def load_helpers():
    spec = importlib.util.spec_from_file_location('reader_links', TOOLS / 'test-reader-links-device.py')
    reader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reader)  # it imports the live-frame helper from the same directory
    helper = reader.u
    helper.device = device  # same driver, but do not dump unsolicited AX/errors to the terminal
    return reader, helper


def device(*args):
    result = subprocess.run(['agent-device', *args, '--platform', 'ios', '--udid', u.SIM,
                             '--session', f'browser-detours-{os.getpid()}'], capture_output=True,
                            text=True, timeout=90)
    if result.returncode:
        raise RuntimeError(f'agent-device {args[0]} failed ({result.returncode})')
    return result.stdout


def tree():
    return device('snapshot', '--force-full')


def wait(text):
    try:
        u.wait(text)
    except RuntimeError as exc:
        raise RuntimeError(f'Expected visible text: {text}') from exc


def quoted(key, value):
    return f'{key}={json.dumps(value, ensure_ascii=False)}'


def tap(label, ident=None, roles=('button', 'cell'), *, scroll=False):
    # IDs first; native list children can materialize as cells instead of buttons.
    selectors = ([quoted('id', ident)] if ident else []) + [f'role={r} {quoted("label", label)}' for r in roles]
    for selector in selectors:
        try:
            device('press', selector, '--settle')
            return
        except RuntimeError:
            continue
    if scroll:
        for selector in selectors:
            try:
                device('scroll', 'down', '--until', selector)
                device('press', selector, '--settle')
                return
            except RuntimeError:
                continue
    raise AssertionError(f'No actionable control: {label} ({ident})')


def controls(start=False):
    tap(START, 'start-open') if start else tap(ADDRESS, 'trail-address')
    wait(SHEET)


def open_url(url, web=False):
    controls(start=True)
    label = 'Web address or Seed link'
    try:
        device('fill', 'id="site-url"', url, '--settle')
    except RuntimeError:
        device('fill', 'role=text-field ' + quoted('label', label), url, '--settle')
    if web:
        tap('Browse as web page', 'site-url-browse', scroll=True)
    else:
        tap('Open', 'site-url-open', scroll=True)


def close_identity():
    tap('Close Identity and settings', 'identity-close')


def identity_empty():
    wait('No identity yet')
    require('No identity yet' in tree(), 'Identity store is not confirmed empty; no capture')


def checkpoint(name, *expected, trail=True):
    print('Checkpoint:', name, flush=True)
    ax = tree()
    require(all(token in ax for token in expected), f'{name}: expected {expected!r} in AX')
    (u.out / (name + '.ax')).write_text(ax)
    u.sim('io', u.SIM, 'screenshot', str(u.out / (name + '.png')))
    if trail and u.trail.is_file():
        (u.out / (name + '.json')).write_bytes(u.trail.read_bytes())
    return ax


def all_nodes(value):
    if isinstance(value, dict):
        if 'rect' in value and any(key in value for key in ('label', 'identifier', 'text')):
            yield value
        for child in value.values():
            yield from all_nodes(child)
    elif isinstance(value, list):
        for child in value:
            yield from all_nodes(child)


def geometry(name, targets):
    # Regular AX frames are clipped to the visible viewport and use logical points.
    # Never infer a touch target from screenshot pixels or contract min-height.
    try:
        payload = json.loads(device('snapshot', '--json'))
    except (RuntimeError, ValueError):
        payload = {}
    rows = {}
    for label, ident in targets:
        nodes = [n for n in all_nodes(payload) if n.get('identifier') == ident]
        if not nodes:
            nodes = [n for n in all_nodes(payload) if n.get('label') == label or n.get('text') == label]
            actionable = [n for n in nodes if str(n.get('role') or n.get('type', '')).lower()
                          in {'button', 'cell', 'tab', 'axbutton', 'axcell'}]
            nodes = actionable  # do not mistake a static child label for the whole target
        rects = {tuple(n['rect'].get(k) for k in ('x', 'y', 'width', 'height'))
                 for n in nodes if isinstance(n['rect'], dict)}
        usable = {r for r in rects if all(isinstance(x, (float, int)) for x in r) and min(r[2:]) > 0}
        rect = next(iter(usable)) if len(usable) == 1 else None
        rows[label] = {'id': ident, 'visibleAXRectPt': dict(zip(('x', 'y', 'width', 'height'), rect)) if rect else None,
                       'atLeast44By44': min(rect[2:]) >= 44 if rect else None}
    write_json(name + '.targets', {'basis': 'visible regular iOS AX frame (logical points); not a hit-region probe',
                                   'targets': rows})
    for label, row in rows.items():
        print(label, row['visibleAXRectPt'] or 'AX dimensions unavailable', flush=True)


def seed_fixture(stack):
    gets = []
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            gets.append(self.path)
            url = urlsplit(self.path)
            q = parse_qs(url.query)
            key = q.get('id', [''])[0].split('/')[-1]
            if url.path == '/hm/api/config':
                result = {'registeredAccountUid': UID}
            elif url.path == '/api/Account':
                result = {'json': {'type': 'account', 'metadata': {'name': 'Reader fixture'}}}
            elif url.path == '/api/Resource' and key in (UID, 'alpha'):
                blocks = [{'block': {'id': f'row{i}', 'type': 'Paragraph',
                                     'text': f'ALPHA marker {i:02}: synthetic reader paragraph.'}}
                          for i in range(90 if key == 'alpha' else 1)]
                result = {'json': {'type': 'document', 'document': {'metadata': {'name': ALPHA_TITLE if key == 'alpha' else 'Reader fixture'},
                                                                    'authors': [], 'content': blocks}}}
            elif url.path == '/api/ListComments':
                result = {'json': {'comments': [], 'authors': {}}}
            elif url.path == '/api/Query':
                result = {'json': {'results': []}}
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())
        def log_message(self, *_):
            pass
    srv = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    stack.callback(srv.server_close)
    stack.callback(thread.join)
    stack.callback(srv.shutdown)
    stack.callback(write_json, 'seed-gets', gets)
    return f'http://127.0.0.1:{srv.server_port}/alpha?source=detour%2Freader'


GUEST = '''<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><title>Synthetic guest form</title></head>
<body><h1>Synthetic guest form</h1>
<p><label for="draft">Guest draft</label><br><input id="draft" type="text" autocomplete="off"
 autocapitalize="none" spellcheck="false"></p>
<button type="button" id="check">Check guest draft</button><p id="result"></p>
<script>
let checks = 0;
const draft = document.getElementById('draft');
document.getElementById('check').onclick = () => {
  draft.blur();
  document.getElementById('result').textContent = `Guest check ${++checks}: ${draft.value}`;
};
</script></body></html>'''


@contextmanager
def recording():
    with (u.out / 'recording.log').open('w') as log:
        p = subprocess.Popen(['xcrun', 'simctl', 'io', u.SIM, 'recordVideo', '--codec=h264', str(u.out / 'journey.mp4')],
                             stdout=log, stderr=log)
        time.sleep(.75)
        require(p.poll() is None, 'Could not start simulator video; inspect recording.log')
        try:
            yield
        finally:
            try:
                r.stop_record(p)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
                raise
    require((u.out / 'journey.mp4').is_file() and (u.out / 'journey.mp4').stat().st_size > 0,
            'Missing video; inspect recording.log')


def ensure_visible(text, ident):
    if text not in tree():
        try:
            device('scroll', 'down', '--until', quoted('id', ident))
        except RuntimeError:
            device('scroll', 'down', '--until', quoted('label', text))
    wait(text)


def baseline():
    wait(START)
    ax = tree()
    require(START in ax and 'Clear recent visits' not in ax, 'Refusing nonempty or unsupported browser baseline')
    ensure_visible(u.EMPTY, 'start-recents-empty')
    ensure_visible(u.NO_PINS, 'start-empty')
    if START not in tree():
        device('scroll', 'up', '--until', 'id="start-open"')
    require(not u.trail.exists(), 'Refusing pre-existing trail')
    controls(start=True)
    tap(IDENTITY, 'browser-identity', scroll=True)
    identity_empty()  # first visit is not recorded and never written to an AX file
    close_identity()
    wait(START)
    require(not u.trail.exists(), 'Unexpected trail from baseline preflight')


@contextmanager
def clean_case(name):
    u.out = u.OUT / name
    u.out.mkdir()
    require(not u.trail.exists(), 'Refusing to start with any existing trail file')
    owned = False
    try:
        device('open', u.APP, '--foreground')
        baseline()
        owned = True
        yield
    finally:
        try:
            device('close')
        finally:
            u.sim('terminate', u.SIM, u.APP, check=False)
        if owned:
            # Baseline was empty; remove only the test trail and clear only test recents.
            u.trail.unlink(missing_ok=True)
            try:
                device('open', u.APP, '--foreground')
                wait(START)
                # At max Dynamic Type the recents/pins sections can be off-screen.
                ax = tree()
                if u.EMPTY not in ax and 'Clear recent visits' not in ax:
                    try:
                        device('scroll', 'down', '--until', 'id="start-clear-recents"')
                    except RuntimeError:
                        device('scroll', 'top', '--settle')
                if 'Clear recent visits' in tree():
                    tap('Clear recent visits', 'start-clear-recents', scroll=True)
                ensure_visible(u.EMPTY, 'start-recents-empty')
                checkpoint('cleaned-recents', u.EMPTY, trail=False)
                ensure_visible(u.NO_PINS, 'start-empty')
                checkpoint('cleaned-pins', u.NO_PINS, trail=False)
                require(not u.trail.exists(), 'Unexpected trail after cleanup')
            finally:
                try:
                    device('close')
                finally:
                    u.sim('terminate', u.SIM, u.APP, check=False)


def trail_entry(name, kind, url):
    state = r.state(name)
    require(len(state['tabs']) == 1, name + ': unexpected tab count')
    tab = r.selected(state)
    require(tab['cursor'] == 0 and len(tab['entries']) == 1, name + ': unexpected trail history')
    entry = tab['entries'][0]
    require(all(entry[k]['url'] == url and entry[k]['kind'] == kind for k in ('requested', 'committed')),
            name + ': requested/committed address or kind changed')
    return tab, entry


def reader_case():
    with clean_case('reader'), ExitStack() as stack:
        alpha = seed_fixture(stack)
        with recording():
            open_url(alpha)
            wait(ALPHA_TITLE)
            wait('ALPHA marker 00')
            checkpoint('01-alpha-top', ALPHA_TITLE, 'ALPHA marker 00')
            for _ in range(6):
                device('scroll', 'down', '0.20', '--settle')
                time.sleep(.5)
                marks = r.markers(tree())
                if marks and '00' not in marks and u.trail.exists():
                    live = json.loads(u.trail.read_bytes())
                    if r.selected(live)['entries'][0].get('position', {}).get('y', 0) > 100:
                        break
            time.sleep(.7)
            before = r.markers(checkpoint('02-alpha-scrolled', ALPHA_TITLE, ADDRESS))
            tab, entry = trail_entry('02-alpha-scrolled', 'seed', alpha)
            y = entry['position']['y']
            require(before and '00' not in before and y > 100, 'Alpha not demonstrably scrolled')
            digest = r.body_pixels('02-alpha-scrolled')
            geometry('02-alpha-scrolled', [(ADDRESS, 'trail-address'), ('Back', 'trail-back'),
                                           ('Forward', 'trail-forward'), ('Tabs, 1 open', 'trail-tabs')])
            controls()
            checkpoint('03-reader-controls', SHEET, alpha, 'Seed lookup service', 'Inbox', IDENTITY)
            geometry('03-reader-controls', [('Inbox', 'browser-inbox'), (IDENTITY, 'browser-identity')])
            tap('Inbox', 'browser-inbox')
            wait('No identity selected')
            checkpoint('04-inbox', 'Inbox', 'No identity selected', 'Identity and settings')
            tap('Identity and settings', 'activity-open-me')
            identity_empty()
            checkpoint('05-inbox-identity', 'No identity yet', 'Identity and settings')
            close_identity()
            wait('No identity selected')
            checkpoint('06-inbox-again', 'Close Inbox', 'No identity selected', 'Identity and settings')
            tap('Close Inbox', 'inbox-close')
            wait(ALPHA_TITLE)
            time.sleep(1)
            after = r.markers(checkpoint('07-alpha-restored', ALPHA_TITLE, ADDRESS))
            tab2, entry2 = trail_entry('07-alpha-restored', 'seed', alpha)
            require(tab2['id'] == tab['id'] and entry2['position']['y'] == y, 'Alpha tab or persisted scroll offset changed')
            require(before & after and '00' not in after, 'Alpha visible marker window changed')
            require(r.body_pixels('07-alpha-restored') == digest, 'Alpha central 60% pixels changed')
            write_json('proof', {'savedYBefore': y, 'savedYAfter': entry2['position']['y'], 'tabId': tab['id'],
                                 'markersBefore': sorted(before), 'markersAfter': sorted(after), 'bmpSha256': digest})
            print(f'PASS Alpha: same tab, saved y={y}, exact central reader pixels', flush=True)


def guest_case(managed):
    with clean_case('guest'), ExitStack() as stack:
        site = u.Site(stack, lambda path: GUEST if path == FORM else False)
        stack.callback(write_json, 'guest-gets', site.gets)
        url = site.origin + FORM + '#draft'
        authority = f'Web address: Not secure · {site.origin}'
        with recording():
            open_url(url, web=True)
            wait(GUEST_TITLE)
            checkpoint('01-guest-loaded', GUEST_TITLE, 'Guest draft', authority)
            device('fill', 'role=text-field label="Guest draft"', DRAFT, '--settle')
            tap('Check guest draft', roles=('button',))
            wait(f'Guest check 1: {DRAFT}')
            checkpoint('02-guest-typed', f'Guest check 1: {DRAFT}', authority)
            u.history('02-guest-typed', [url], 0)
            tab, _ = trail_entry('02-guest-typed', 'web', url)
            require(site.gets == [FORM], 'Expected exactly one initial GET; see guest-gets.json')
            controls()
            checkpoint('03-guest-controls', SHEET, 'Web trail address', url, 'Not secure', IDENTITY)
            geometry('03-guest-controls', [('Inbox', 'browser-inbox'), (IDENTITY, 'browser-identity')])
            tap(IDENTITY, 'browser-identity')
            identity_empty()
            checkpoint('04-guest-identity', 'Identity and settings', 'No identity yet')
            close_identity()
            wait(GUEST_TITLE)
            checkpoint('05-guest-returned', GUEST_TITLE, authority)
            # A new read of the actual HTML input.value, not the pre-detour receipt.
            tap('Check guest draft', roles=('button',))
            wait(f'Guest check 2: {DRAFT}')
            time.sleep(1.5)  # allow unexpected re-mount requests / trail writes to show up
            checkpoint('06-guest-value-verified', f'Guest check 2: {DRAFT}', authority)
            u.history('06-guest-value-verified', [url], 0)
            restored, _ = trail_entry('06-guest-value-verified', 'web', url)
            require(restored['id'] == tab['id'], 'Guest selected tab changed')
            require(site.gets == [FORM], 'Extra GET after detour; see guest-gets.json')
            write_json('guest-detour-proof', {'gets': list(site.gets), 'tabId': tab['id'], 'draft': DRAFT})
            print('PASS guest: DOM input.value survives native Identity detour; exactly one loopback GET', flush=True)
            if managed:
                controls()
                tap(IDENTITY, 'browser-identity')
                identity_empty()
                tap('Managed agents', 'me-agents', scroll=True)
                wait('Return to browser')
                checkpoint('07-managed-agents', 'Return to browser')
                tap('Return to browser', 'agents-return')
                # The independent Agents stack can return to its Identity caller.
                if 'Close Identity and settings' in tree():
                    identity_empty()
                    checkpoint('08-managed-return-identity', 'No identity yet')
                    close_identity()
                wait(GUEST_TITLE)
                checkpoint('09-managed-return-browser', GUEST_TITLE, authority)


def settings_size():
    return device('settings', 'text-size', '--json')


def size_token(raw):
    pattern = (r'accessibility-(?:extra-){0,3}large|accessibility-medium|'
               r'(?:extra-){1,3}large|extra-small|medium|small|large')
    found = re.search(r'"category"\s*:\s*"(' + pattern + r')"', raw, re.I)
    require(found, 'Could not read the Dynamic Type category')
    return found.group(1).lower()


def layout_matrix():
    old_appearance = u.sim('ui', u.SIM, 'appearance').strip().lower()
    require(old_appearance in ('light', 'dark', 'unspecified'), 'Cannot read a restorable appearance; no settings changed')
    old_size = size_token(settings_size())
    try:
        device('settings', 'text-size', MAX_SIZE)
        require(size_token(settings_size()) == MAX_SIZE, 'Max Dynamic Type readback did not match')
        for mode in ('light', 'dark'):
            u.sim('ui', u.SIM, 'appearance', mode)
            seen = u.sim('ui', u.SIM, 'appearance').strip().lower()
            require(seen == mode, 'Appearance readback did not match')
            with clean_case('max-' + mode), ExitStack() as stack:
                applied_size = size_token(settings_size())
                require(applied_size == MAX_SIZE, 'Dynamic Type changed unexpectedly')
                write_json('os-preferences', {'appearance': seen, 'dynamicType': applied_size})
                alpha = seed_fixture(stack)
                with recording():
                    open_url(alpha)
                    wait('ALPHA marker 00')
                    checkpoint('01-active-trail', ADDRESS)
                    geometry('01-active-trail', [(ADDRESS, 'trail-address'), ('Back', 'trail-back'),
                                                 ('Forward', 'trail-forward'), ('Tabs, 1 open', 'trail-tabs')])
                    controls()
                    checkpoint('02-controls-top', SHEET)
                    ensure_visible('Inbox', 'browser-inbox')
                    checkpoint('03-controls-inbox', 'Inbox')
                    geometry('03-controls-inbox', [('Inbox', 'browser-inbox'), (IDENTITY, 'browser-identity')])
                    tap('Inbox', 'browser-inbox', scroll=True)
                    wait('No identity selected')
                    checkpoint('04-inbox-reached', 'Close Inbox')
                    geometry('04-inbox-reached', [('Close Inbox', 'inbox-close')])
                    tap('Close Inbox', 'inbox-close')
                    wait('ALPHA marker 00')
                    controls()
                    ensure_visible(IDENTITY, 'browser-identity')
                    checkpoint('05-controls-identity', IDENTITY)
                    geometry('05-controls-identity', [('Inbox', 'browser-inbox'), (IDENTITY, 'browser-identity')])
                    tap(IDENTITY, 'browser-identity', scroll=True)
                    identity_empty()
                    checkpoint('06-identity-reached', 'No identity yet')
                    geometry('06-identity-reached', [('Close Identity and settings', 'identity-close')])
                    close_identity()
                    wait('ALPHA marker 00')
    finally:
        try:
            u.sim('ui', u.SIM, 'appearance', old_appearance)
        finally:
            device('settings', 'text-size', old_size)


def main():
    global r, u
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--layout-matrix', action='store_true', help='also record controls at max Dynamic Type in light and dark')
    parser.add_argument('--managed-agents', action='store_true', help='also exercise explicit Managed agents and Return to browser')
    parser.add_argument('--layout-only', action='store_true', help='run only the max-type appearance checks')
    args = parser.parse_args()
    if not os.getenv('EXACT_SIM') or not os.getenv('TRAIL_EVIDENCE'):
        parser.error('EXACT_SIM and TRAIL_EVIDENCE are required')
    os.umask(0o077)
    r, u = load_helpers()
    require(re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', u.SIM), 'Use an explicit simulator UDID, not booted')
    u.OUT.mkdir(parents=True, mode=0o700, exist_ok=False)
    u.trail = Path(u.sim('get_app_container', u.SIM, u.APP, 'data')) / 'Library/Application Support/exact' / u.APP / 'data/read-trails.json'
    cases = [('reader', reader_case), ('guest', lambda: guest_case(args.managed_agents))]
    if args.layout_only:
        cases = []
    if args.layout_matrix or args.layout_only:
        cases.append(('layout-matrix', layout_matrix))
    failures = {}
    for name, case in cases:
        try:
            case()
        except (AssertionError, RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
            failures[name] = str(exc)
            print(f'FAIL {name}: {exc}', file=sys.stderr, flush=True)
    (u.OUT / 'result.json').write_text(json.dumps({'failed': failures}, indent=2) + '\n')
    print('Evidence:', u.OUT, flush=True)
    return bool(failures)


if __name__ == '__main__':
    raise SystemExit(main())
