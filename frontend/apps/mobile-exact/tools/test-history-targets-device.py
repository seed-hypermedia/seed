#!/usr/bin/env python3
"""Probe enabled native Back and Forward against a live, two-entry WKWebView.
Requires the same exclusive, unsigned standby as test-browser-detours-device.py.
"""
import importlib.util
import json
import os
import time
from contextlib import ExitStack
from pathlib import Path

spec = importlib.util.spec_from_file_location('detours', Path(__file__).with_name('test-browser-detours-device.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def main():
    m.r, m.u = m.load_helpers()
    u = m.u
    os.umask(0o077)
    u.OUT.mkdir(parents=True, exist_ok=False)
    u.trail = Path(u.sim('get_app_container', u.SIM, u.APP, 'data')) / 'Library/Application Support/exact' / u.APP / 'data/read-trails.json'
    ui = lambda key, *args: u.sim('ui', u.SIM, key, *args)
    appearance, size = ui('appearance'), ui('content_size')
    assert appearance in ('light', 'dark') and size not in ('unknown', 'unsupported')
    receipts = []
    try:
        ui('content_size', 'large')
        with m.clean_case('history'), ExitStack() as stack:
            # Return to ordinary type before clean_case reaches the guest cleanup rows.
            stack.callback(ui, 'content_size', 'large')
            site = u.Site(stack, lambda path: u.WIZARD if path == u.START.split('#')[0] else False)
            urls = [site.origin + path for path in [u.START, u.STEP]]
            m.open_url(urls[0], web=True)
            m.wait('Step one')
            u.click('Next step')
            m.wait('Step two')
            for category in ('large', m.MAX_SIZE):
                for mode in ('light', 'dark'):
                    ui('content_size', category)
                    ui('appearance', mode)
                    assert (ui('content_size'), ui('appearance')) == (category, mode)
                    for side in (-1, 1):
                        for name, dest, cursor in [('Back', 'Step one', 0), ('Forward', 'Step two', 1)]:
                            ident = 'trail-' + name.lower()
                            data = json.loads(m.device('snapshot', '--json'))
                            node, = [n for n in m.all_nodes(data) if n.get('type') == 'Button' and n.get('identifier') == ident]
                            frame = node['rect']
                            x, y, w, h = (frame[k] for k in ('x', 'y', 'width', 'height'))
                            assert min(w, h) >= 43.99 and not node.get('disabled')
                            # Sample the vertical axis away from the label and rounded corners.
                            pt = [round(x + w/2), round(y + h/2 + side * min(22, h/2 - 1))]
                            m.device('press', *map(str, pt), '--settle')
                            m.wait(dest)
                            time.sleep(.5)
                            state = json.loads(u.trail.read_text())
                            tab, = state['tabs']
                            assert tab['cursor'] == cursor and tab['id'] == state['selectedTabId']
                            assert all([e[k]['url'] for e in tab['entries']] == urls for k in ('requested', 'committed'))
                            receipts.append(dict(category=category, appearance=mode, id=ident, rectPt=frame,
                                                 tapPt=pt, observed=dest, persistedCursor=cursor))
                            print('PASS', mode, category, ident, pt, dest, flush=True)
    finally:
        ui('content_size', size)
        ui('appearance', appearance)
        assert (ui('content_size'), ui('appearance')) == (size, appearance)
        (u.OUT / 'history-hits.json').write_text(json.dumps(receipts, indent=2) + '\n')


if __name__ == '__main__':
    main()
