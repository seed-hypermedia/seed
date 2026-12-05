#!/usr/bin/env python3
"""Real reader link and Directory taps in the installed standalone iOS app.

Run from mobile-exact on an exclusively allocated empty simulator:
  EXACT_SIM=<UDID> TRAIL_EVIDENCE=/new/path python3 tools/test-reader-links-device.py
No install, reset, identity mutation or hosted content. Requires agent-device/xcrun.
Reuses the live-frame driver's strict empty-baseline/owned-trail cleanup.
"""
import hashlib
import importlib.util
import json
import re
import signal
import struct
import subprocess
import tempfile
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

spec = importlib.util.spec_from_file_location('device_driver', Path(__file__).with_name('test-live-frame-device.py'))
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)
UID = 'reader-link-fixture'
TITLES = {'alpha': 'Reader Alpha', 'beta': 'Directory Beta', 'other': 'Independent notes', UID: 'Reader fixture'}


def state(name):
    return json.loads((u.out / (name + '.json')).read_bytes())


def selected(s):
    return next(t for t in s['tabs'] if t['id'] == s['selectedTabId'])


def markers(tree):
    return set(re.findall(r'ALPHA marker (\d+)', tree))


def body_pixels(name):
    # AX backends disagree about partly occluded edge rows after navigation.
    # Compare the actual central 60% of the screenshot, excluding changing
    # status/navigation chrome, in addition to the saved offset and link marker.
    image = u.out / (name + '.png')
    width, height = struct.unpack('>II', image.read_bytes()[16:24])
    cropped_height = int(height * 0.6)
    with tempfile.TemporaryDirectory() as tmp:
        bitmap = Path(tmp) / 'body.bmp'
        subprocess.run(['sips', '--cropToHeightWidth', str(cropped_height), str(width),
                        '-s', 'format', 'bmp', str(image), '--out', str(bitmap)],
                       check=True, capture_output=True)
        digest = hashlib.sha256(bitmap.read_bytes()).hexdigest()
    (u.out / (name + '.pixels.json')).write_text(json.dumps({
        'centerCropWidth': width, 'centerCropHeight': cropped_height,
        'sourceHeight': height, 'bmpSha256': digest,
    }, indent=2))
    return digest


def open_seed(url):
    u.press('Address and controls'); u.wait('Web address or Seed link')
    u.device('fill', 'role=text-field', url, '--settle')
    u.device('press', 'role=cell label="Open"', '--settle')


def stop_record(p):
    if p.poll() is None:
        p.send_signal(signal.SIGINT)
        p.wait(timeout=20)


def reader_links(stack):
    requests = []
    guest = u.Site(stack, lambda path: '<meta name="viewport" content="width=device-width"><title>Not authority</title><h1>Reader link guest</h1>'
                   if path == '/ordinary?source=a%2Fb' else False)
    web_url = guest.origin + '/ordinary?source=a%2Fb#paragraph'

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            print('SEED GET', self.path, flush=True)
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            key = query.get('id', [''])[0].split('/')[-1]
            if url.path == '/hm/api/config':
                value = {'registeredAccountUid': UID}
            else:
                if url.path == '/api/Account':
                    value = {'type': 'account', 'metadata': {'name': TITLES[UID]}}
                elif url.path == '/api/Resource' and key in TITLES:
                    blocks = []
                    for i in range(80 if key == 'alpha' else 3):
                        text = f'{key.upper()} marker {i:02}: synthetic reader paragraph.'
                        block = {'id': f'row{i}', 'type': 'Paragraph', 'text': text}
                        if key == 'alpha' and i == 16:
                            prefix = 'ALPHA marker 16: '
                            label = 'Open ordinary HTTP'
                            block['text'] = prefix + label
                            block['annotations'] = [{'type': 'Link', 'starts': [len(prefix)], 'ends': [len(prefix + label)], 'link': web_url}]
                        blocks.append({'block': block})
                    value = {'type': 'document', 'document': {'metadata': {'name': TITLES[key]}, 'authors': [], 'content': blocks}}
                elif url.path == '/api/ListComments':
                    value = {'comments': [], 'authors': {}}
                elif url.path == '/api/Query':
                    include = json.loads(query.get('includes', ['[]'])[0])
                    is_directory = include and include[0].get('mode') == 'AllDescendants'
                    value = {'results': [{'id': {'uid': UID, 'path': [k]}, 'metadata': {'name': TITLES[k]}, 'authors': []}
                                         for k in ['alpha', 'beta', 'other']] if is_directory else []}
                else:
                    self.send_error(404)
                    return
                value = {'json': value}
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(value).encode())

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    stack.callback(server.server_close); stack.callback(thread.join); stack.callback(server.shutdown)
    origin = f'http://127.0.0.1:{server.server_port}'
    alpha = origin + '/alpha?source=reader%2Ftest'
    other = origin + '/other'
    beta = origin + '/hm/' + UID + '/beta'
    (u.out / 'fixtures.json').write_text(json.dumps(dict(seed=origin, alpha=alpha, beta=beta, other=other, web=web_url), indent=2))
    recorder = subprocess.Popen(['xcrun', 'simctl', 'io', u.SIM, 'recordVideo', '--codec=h264', str(u.out / 'journey.mp4')])
    stack.callback(stop_record, recorder)
    open_seed(other); u.wait(TITLES['other']); u.wait('OTHER marker 00')
    u.snap('first-tab')
    untouched = selected(state('first-tab'))
    u.press('Tabs, 1 open'); u.click('New tab'); u.wait('Tabs, 2 open')
    open_seed(alpha); u.wait(TITLES['alpha']); u.wait('ALPHA marker 00')
    u.snap('alpha-top')
    for _ in range(8):
        u.device('scroll', 'down', '0.2', '--settle'); time.sleep(0.5)
        if 'Open ordinary HTTP' in u.device('snapshot', '-i'):
            break
    tree = u.snap('before-link')
    before = markers(tree)
    assert before and '00' not in before and 'Open ordinary HTTP' in tree, tree
    before_tab = selected(state('before-link'))
    y = before_tab['entries'][0]['position']['y']
    assert y > 100, y
    before_pixels = body_pixels('before-link')

    def restored(name):
        tree = u.snap(name)
        tab = selected(state(name))
        assert tab['id'] == before_tab['id'] and tab['cursor'] == 0, tab
        assert tab['entries'][0]['position']['y'] == y, tab
        assert '16' in markers(tree), tree
        assert body_pixels(name) == before_pixels, f'{name}: reader body pixels changed'
        return tree

    # This is an actual native inline-link tap, not an Address form or route injection.
    u.click('Open ordinary HTTP')
    u.wait('Reader link guest'); time.sleep(1)
    tree = u.snap('ordinary-http')
    u.authority(tree, guest.origin)
    current = selected(state('ordinary-http'))
    assert current['id'] == before_tab['id'] and current['cursor'] == 1, current
    assert [e['committed']['kind'] for e in current['entries']] == ['seed', 'web'], current
    assert current['entries'][1]['requested']['url'] == current['entries'][1]['committed']['url'] == web_url, current
    assert guest.gets == ['/ordinary?source=a%2Fb'], guest.gets
    u.press('Back'); u.wait(TITLES['alpha']); time.sleep(1)
    restored('back-from-web')
    print('PASS actual inline HTTP tap, selected second tab, Back to identical central reader pixels and saved offset', sorted(before), 'saved y=', y, flush=True)
    u.press('Directory'); u.wait(TITLES['beta']); u.snap('directory')
    u.click(TITLES['beta']); u.wait(TITLES['beta']); u.wait('BETA marker 00'); time.sleep(1)
    u.snap('directory-beta')
    current = selected(state('directory-beta'))
    assert current['id'] == before_tab['id'] and current['cursor'] == 1, current
    assert [e['committed']['url'] for e in current['entries']] == [alpha, beta], current
    assert [e['committed']['server'] for e in current['entries']] == [origin, origin], current
    u.press('Back'); u.wait(TITLES['alpha']); time.sleep(1)
    restored('back-from-directory')
    saved = state('back-from-directory')
    assert next(t for t in saved['tabs'] if t['id'] == untouched['id']) == untouched, saved
    assert selected(saved)['cursor'] == 0
    u.press('Tabs, 2 open'); u.snap('tabs'); u.press(TITLES['other']); u.wait(TITLES['other']); u.wait('OTHER marker 00')
    tree = u.snap('first-tab-unchanged')
    assert '[button] "Back" [disabled]' in tree and '[button] "Forward" [disabled]' in tree, tree
    u.press('Tabs, 2 open'); u.press(TITLES['alpha']); u.wait(TITLES['alpha']); time.sleep(1)
    restored('second-tab-restored')
    print('PASS Directory row and Back restore reader pixels and offset; other tab independent; switching restores second tab', flush=True)
    (u.out / 'requests.json').write_text(json.dumps({'seed': requests, 'web': guest.gets}, indent=2))
    stop_record(recorder)


if __name__ == '__main__':
    u.OUT.mkdir(parents=True, exist_ok=False)
    u.trail = Path(u.sim('get_app_container', u.SIM, u.APP, 'data')) / 'Library/Application Support/exact' / u.APP / 'data/read-trails.json'
    u.run(reader_links)
