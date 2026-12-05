#!/usr/bin/env python3
"""READ-13 native coordinate/AX evidence. Run on Clipper, not in CI:

    EXACT_SIM=<explicit-UDID> python3 -B tools/test-browser-targets-device.py

Parent must own the already booted, unlocked, exclusive simulator. Install the
standalone first, with no identity, pins, recents or trail, app terminated, and no
system prompts. stdout is the only evidence output. --case selects one matrix row.
No site loads, selector activation, accessibility hitpoints, screenshots, builds,
installs, deletes, app-data writes by the driver, or credential paths.
"""
import argparse
import json
import math
import os
import re
import signal
import sys
import subprocess
import time
from pathlib import Path

APP = 'media.hyper.seed'
MAX = 'accessibility-extra-extra-extra-large'
SIZES = {'extra-small', 'small', 'medium', 'large', 'extra-large', 'extra-extra-large',
         'extra-extra-extra-large', 'accessibility-medium', 'accessibility-large',
         'accessibility-extra-large', 'accessibility-extra-extra-large', MAX}
MATRIX = {f'{mode}-{name}': (mode, size) for name, size in [('large', 'large'), ('max', MAX)]
          for mode in ('light', 'dark')}
# Fixed public identifiers and guest-only labels. Native list wrappers may expose cells.
TARGETS = {
    'trail-address': ('Address and controls',),
    'trail-tabs': ('Tabs, 1 open',),
    'trail-back': ('Back',),
    'trail-forward': ('Forward',),
    'start-open': ('Enter a Seed or web address',),
    'open-site-cancel': ('Cancel',),
    'tabs-done': ('Done',),
    'browser-inbox': ('Inbox',),
    'browser-identity': ('Identity · No identity selected',),
    'browser-agents': ('Managed agents',),
    'activity-open-me': ('Identity and settings',),
    'identity-close': ('Close Identity and settings',),
    'inbox-close': ('Close Inbox',),
    'me-agents': ('Managed agents',),
    'agents-return': ('Return to browser',),
}
ACTION_ROLES = {'button', 'cell', 'link', 'tab', 'axbutton', 'axcell', 'axlink',
                'xcuielementtypebutton', 'xcuielementtypecell', 'xcuielementtypelink'}
SCROLLABLE = {'browser-inbox', 'browser-identity', 'browser-agents', 'activity-open-me', 'me-agents', 'identity-close'}
MODALS = {'controls', 'tabs', 'inbox', 'identity', 'agents'}
SLOTS = ('x-', 'x+', 'y-', 'y+')
REQUIRED = {
    'dock/address', 'dock/tabs', 'dock/back-disabled', 'dock/forward-disabled',
    'controls/inbox', 'controls/identity', 'controls/managed-agents',
    'inbox/open-identity', 'inbox/close-to-browser', 'identity/close-to-inbox',
    'identity/close-to-browser',
}


class Check(Exception):
    """Only static, sanitized failure codes may be supplied."""


class Interrupted(BaseException):
    pass


def need(ok, code):
    if not ok:
        raise Check(code)


def safe_error(exc):
    return str(exc) if isinstance(exc, (Check, Interrupted)) else type(exc).__name__


def run(argv, code, timeout=30, check=True):
    try:
        result = subprocess.run(argv, text=True, capture_output=True, stdin=subprocess.DEVNULL,
                                timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Check(code + '-timeout') from None
    if check and result.returncode:
        raise Check(code + '-failed')
    return result.stdout.strip()


def payload(raw):
    try:
        data = json.loads(raw)
    except ValueError:
        raise Check('invalid-cli-json') from None
    need(not isinstance(data, dict) or data.get('success') is not False, 'cli-json-not-success')
    return data


def dicts(v):
    if isinstance(v, dict):
        yield v
        for child in v.values():
            yield from dicts(child)
    elif isinstance(v, list):
        for child in v:
            yield from dicts(child)


def rect(v):
    if not isinstance(v, dict):
        return None
    r = tuple(v.get(k) for k in ('x', 'y', 'width', 'height'))
    if all(type(n) in (int, float) and math.isfinite(n) for n in r) and min(r[2:]) > 0:
        return r
    return None


def names(n):
    return (n.get('label'), n.get('text'))


class AX:
    def __init__(self, data):
        self.nodes = [n for n in dicts(data) if any(k in n for k in ('identifier', 'role', 'type', 'kind'))]
        need(self.nodes, 'no-regular-AX-nodes')

    def seen(self, *keys):
        return any(rect(n.get('rect')) and (n.get('identifier') in keys or any(k in keys for k in names(n)))
                   for n in self.nodes)

    def with_id_prefix(self, prefix):
        return [n for n in self.nodes if str(n.get('identifier', '')).startswith(prefix)]

    def target(self, key):
        ids = [n for n in self.nodes if rect(n.get('rect')) and n.get('identifier') == key]
        labels = [n for n in self.nodes if rect(n.get('rect')) and any(x in TARGETS[key] for x in names(n))
                  and any(str(n.get(role, '')).lower() in ACTION_ROLES for role in ('kind', 'role', 'type'))]
        # The same row can project as a cell and child. Prefer its actionable ID candidate.
        actionable = [n for n in ids if any(str(n.get(role, '')).lower() in ACTION_ROLES
                                            for role in ('kind', 'role', 'type'))]
        matches = actionable or ids or labels
        if not matches:
            return None
        frames = {rect(n.get('rect')) for n in matches}
        need(len(frames) == 1, 'ambiguous-regular-AX-frame-' + key)
        states = {n.get('enabled') for n in matches if type(n.get('enabled')) is bool}
        need(len(states) <= 1, 'conflicting-AX-enabled-' + key)
        return next(iter(frames)), next(iter(states), None), 'id' if ids else 'actionable-label'

    def states(self):
        s = set()
        if self.seen('Browser controls', 'open-site-cancel'):
            s.add('controls')
        if self.seen('Browser tabs', 'trail-new'):
            s.add('tabs')
        if self.seen('inbox-close', 'Close Inbox') and self.seen(
                'activity-open-me', 'activity-placeholder', 'No identity selected'):
            s.add('inbox')
        if self.seen('identity-close', 'Close Identity and settings', 'Identity and settings') and self.seen(
                'me-empty', 'No identity yet', 'me-create', 'Create identity', 'me-list'):
            s.add('identity')
        if self.seen('agents-return', 'Return to browser') and self.seen(
                'Agents', 'agents-placeholder', 'agents-no-identity', 'Choose an identity', 'agents-server'):
            s.add('agents')
        # Require a foreground browser target and one default tab; an underlying retained
        # reader/dock may temporarily show in AX during native modal transitions.
        if not (s & MODALS) and self.seen('trail-address', 'Address and controls') and self.seen('Tabs, 1 open'):
            if self.seen('start-title', 'start-open', 'Enter a Seed or web address', 'start-recents-empty'):
                s.add('browser')
        return s

    def safe_guest(self, state):
        if state == 'browser':
            return not (self.with_id_prefix('start-recent-0') or self.with_id_prefix('start-pin-0')
                        or self.seen('start-clear-recents', 'Clear recent visits', 'trail-error'))
        if state == 'controls':
            return not self.seen('browser-requested-address', 'Web trail address', 'Seed requested address')
        if state == 'inbox':
            return not self.seen('activity-settings', 'Email notifications')
        if state == 'identity':
            return not (self.with_id_prefix('me-id-') or self.with_id_prefix('me-current') or self.seen('me-failed'))
        return True


def point(frame, slot):
    """Use integer native points strictly inside AX bounds, never a reported hitpoint."""
    x, y, w, h = frame
    limits = [(math.floor(a) + 1, math.ceil(a + b) - 1) for a, b in ((x, w), (y, h))]
    need(all(lo <= hi and lo >= 0 for lo, hi in limits), 'no-integer-interior-for-touch')
    centers = [(lo + hi) // 2 for lo, hi in limits]
    if slot != 'center':
        axis = int(slot[0] == 'y')
        lo, hi = limits[axis]
        # A 44pt chord centered on the target when possible, otherwise widest interior chord.
        left = max(lo, min(hi - 44, centers[axis] - 22))
        right = min(hi, left + 44)
        centers[axis] = left if slot[1] == '-' else right
    return tuple(centers)


class Device:
    def __init__(self, udid):
        self.udid = udid
        self.session = f'read13-targets-{os.getpid()}'
        self.opened = False
        self.ax = None

    def sim(self, *args, check=True):
        return run(['xcrun', 'simctl', *args], 'simctl-' + args[0], check=check)

    def cli(self, *args, timeout=25):
        return run(['agent-device', *args, '--platform', 'ios', '--udid', self.udid,
                    '--session', self.session, '--json'], 'agent-device-' + args[0], timeout=timeout)

    def size(self, value=None):
        if value is not None:
            self.cli('settings', 'text-size', value)
        data = payload(self.cli('settings', 'text-size'))
        values = {n['category'] for n in dicts(data) if isinstance(n.get('category'), str)}
        need(len(values) == 1 and values <= SIZES, 'dynamic-type-not-restorable')
        return next(iter(values))

    def appearance(self, value=None):
        if value is not None:
            self.sim('ui', self.udid, 'appearance', value)
        seen = self.sim('ui', self.udid, 'appearance').lower()
        need(seen in {'light', 'dark', 'unspecified'}, 'appearance-not-restorable')
        return seen

    def stopped(self):
        listing = self.sim('spawn', self.udid, 'launchctl', 'list')
        lines = listing.splitlines()
        need(lines and lines[0].split()[:3] == ['PID', 'Status', 'Label'], 'process-list-unreadable')
        return not any(re.match(r'^\s*\d+\s+\S+\s+UIKitApplication:' + re.escape(APP) + r'(?:\[|\s|$)', line)
                       for line in lines[1:])

    def stop(self):
        error = None
        if self.opened:
            try:
                self.cli('close')
                self.opened = False
            except Check as exc:
                error = exc
            finally:
                self.sim('terminate', self.udid, APP, check=False)
        self.ax = None
        need(self.stopped(), 'app-not-terminated')
        if error:
            raise error

    def open(self, relaunch=False):
        if relaunch:
            self.stop()
        self.opened = True  # cleanup even if the command times out after launch
        self.cli('open', APP, '--foreground', timeout=65)
        return self.wait('browser', budget=12)

    def snapshot(self):
        self.ax = AX(payload(self.cli('snapshot', '--force-full', '--timeout', '8500', timeout=12)))
        return self.ax

    def wait(self, state, *, budget=4, before=None):
        deadline = time.monotonic() + budget
        time.sleep(.35)
        last = None
        while True:
            ax = self.snapshot()
            if ax.states() == {state}:
                need(ax.safe_guest(state), 'non-guest-' + state)
                # Disabled taps must remain on browser across independent post-dispatch reads.
                if before != state or last == state:
                    return ax
                last = state
            else:
                last = None
            if time.monotonic() >= deadline:
                raise Check('expected-state-' + state)
            time.sleep(.18)

    def require_state(self, state):
        ax = self.ax or self.snapshot()
        need(ax.states() == {state} and ax.safe_guest(state), 'precondition-state-' + state)
        return ax

    def find(self, key, state):
        ax = self.require_state(state)
        found = ax.target(key)
        if key not in SCROLLABLE or (found and min(found[0][2:]) >= 44):
            return found
        if not found:
            selectors = [f'id="{key}"', f'label={json.dumps(TARGETS[key][0], ensure_ascii=False)}']
            for selector in selectors:
                try:
                    self.cli('scroll', 'up' if key == 'identity-close' else 'down', '--until', selector, '--max-passes', '4')
                except Check:
                    pass  # still read the fresh frame; selectors never activate anything
                ax = self.wait(state)
                found = ax.target(key)
                if found:
                    break
        # If present but clipped short, try revealing farther down once. Never reuse a stale frame.
        if found and found[0][3] < 44:
            try:
                self.cli('scroll', 'down', '0.16')
            except Check:
                pass
            ax = self.wait(state)
            newer = ax.target(key)
            if newer:
                found = newer
            else:
                try:
                    self.cli('scroll', 'up', '0.15')
                except Check:
                    pass
                found = self.wait(state).target(key)
        return found

    def click(self, xy):
        payload(self.cli('press', str(xy[0]), str(xy[1]), '--settle'))  # literal x y; never a selector or ref

    def center(self, key, source, dest):
        found = self.find(key, source)
        need(found is not None and found[1] is not False, 'setup-unavailable-' + key)
        self.click(point(found[0], 'center'))
        return self.wait(dest)

    def baseline(self, trail, check_contents):
        need(not trail.exists(), 'unexpected-persistent-trail')
        self.require_state('browser')
        if check_contents:
            # Look at the empty-state markers; never list URL values, and at max size scroll
            # only if needed. Relaunch afterward rather than relying on the restored offset.
            for ident, label in [('start-recents-empty', 'Pages you successfully open appear here.'),
                                 ('start-empty', 'Open a Seed site, then pin its address here.')]:
                if not self.ax.seen(ident, label):
                    try:
                        self.cli('scroll', 'down', '--until', f'id="{ident}"', '--max-passes', '5')
                    except Check:
                        pass
                    self.wait('browser')
                need(self.ax.seen(ident, label), 'empty-baseline-not-visible-' + ident)
        entry = 'start-open' if self.ax.target('start-open') else 'trail-address'
        self.center(entry, 'browser', 'controls')
        self.find('browser-identity', 'controls')
        need(self.ax.seen('Identity · No identity selected'), 'guest-identity-control-not-confirmed')
        self.center('browser-identity', 'controls', 'identity')
        need(self.ax.seen('me-empty', 'No identity yet'), 'empty-identity-not-verified')
        self.center('identity-close', 'identity', 'browser')
        need(not trail.exists(), 'unexpected-persistent-trail')


def probe(d, row, name, key, source, dest, slot, *, disabled=False):
    receipt = {'target': key, 'slot': slot, 'from': source, 'expected': dest,
               'dispatch': False, 'observed': None}
    print(name, slot, file=sys.stderr, flush=True)
    row['targets'].setdefault(name, []).append(receipt)
    try:
        found = d.find(key, source)
        if not found:
            receipt['status'] = 'disabled-expected-AX-not-exposed' if disabled else 'frame-unavailable'
            if disabled:
                return
            raise Check('frame-unavailable-' + key)
        frame, enabled, matched = found
        receipt.update(visibleAXRectPt=dict(zip(('x', 'y', 'width', 'height'), frame)),
                       axAtLeast44By44=min(frame[2:]) >= 44 - 1e-6, axEnabled=enabled, matchedBy=matched)
        if disabled:
            need(enabled is not True, 'guest-history-unexpectedly-enabled-' + key)
        else:
            need(enabled is not False, 'unexpectedly-disabled-' + key)
        xy = point(frame, slot)
        receipt['tapPt'] = dict(zip(('x', 'y'), xy))
        d.click(xy)
        receipt['dispatch'] = True
        ax = d.wait(dest, budget=1.4 if disabled else 3.0, before=source)
        receipt['observed'] = dest
        if dest == 'identity':
            # Returning from a lower list row preserves its offset. Reveal the first
            # section before requiring the empty marker or sampling Close again.
            if not ax.seen('me-empty', 'No identity yet'):
                d.cli('scroll', 'top', '--settle')
                ax = d.wait('identity')
            need(ax.seen('me-empty', 'No identity yet'), 'empty-identity-not-verified')
            receipt['guestIdentityEmpty'] = True
        if dest == 'tabs':
            # The default tab is selected. At max text the selected row can be below fold.
            if not ax.seen('trail-select-1', 'Selected · New tab'):
                try:
                    d.cli('scroll', 'down', '--until', 'id="trail-select-1"', '--max-passes', '4')
                except Check:
                    pass
                ax = d.wait('tabs')
            need(ax.seen('trail-select-1', 'Selected · New tab') and not ax.with_id_prefix('trail-select-2'),
                 'default-tab-not-verified')
            receipt['guestDefaultTabSelected'] = True
        receipt['status'] = 'disabled-confirmed' if disabled and enabled is False else (
            'non-activating-AX-enabled-unavailable' if disabled else 'activated')
    except Check as exc:
        receipt.setdefault('status', 'failed')
        receipt['error'] = safe_error(exc)
        states = d.ax.states() if d.ax else set()
        receipt['observed'] = next(iter(states)) if len(states) == 1 else None
        # A missed edge should not hide later controls. Any center recovery is NOT a sample.
        # Do not touch further on unexpected routes or unexpected account state.
        if not disabled and receipt['observed'] == source and d.ax.safe_guest(source):
            try:
                d.center(key, source, dest)
                receipt['setupRecovery'] = 'center-reached-destination'
                return
            except Check:
                receipt['setupRecovery'] = 'center-did-not-reach-destination'
        raise


def survey(d, row):
    def p(name, key, src, dst, slot, **kw):
        probe(d, row, name, key, src, dst, slot, **kw)

    def chain(name, slot, fn):
        try:
            if not d.ax or d.ax.states() != {'browser'}:
                d.open(relaunch=True)
            fn()
        except Check as exc:
            row['journeyErrors'].append({'journey': name, 'slot': slot, 'error': safe_error(exc)})
            d.ax = None

    for slot in SLOTS:
        def inbox():
            p('dock/address', 'trail-address', 'browser', 'controls', slot)
            p('controls/inbox', 'browser-inbox', 'controls', 'inbox', slot)
            p('inbox/open-identity', 'activity-open-me', 'inbox', 'identity', slot)
            p('identity/close-to-inbox', 'identity-close', 'identity', 'inbox', slot)
            p('inbox/close-to-browser', 'inbox-close', 'inbox', 'browser', slot)

        def identity():
            d.center('trail-address', 'browser', 'controls')
            p('controls/identity', 'browser-identity', 'controls', 'identity', slot)
            p('identity/close-to-browser', 'identity-close', 'identity', 'browser', slot)

        def agents():
            d.center('trail-address', 'browser', 'controls')
            p('controls/managed-agents', 'browser-agents', 'controls', 'agents', slot)
            p('agents/return-to-browser', 'agents-return', 'agents', 'browser', slot)

        def tabs():
            p('dock/tabs', 'trail-tabs', 'browser', 'tabs', slot)
            d.center('tabs-done', 'tabs', 'browser')

        def disabled():
            p('dock/back-disabled', 'trail-back', 'browser', 'browser', slot, disabled=True)
            p('dock/forward-disabled', 'trail-forward', 'browser', 'browser', slot, disabled=True)

        for name, fn in [('inbox', inbox), ('identity', identity), ('agents', agents),
                         ('tabs', tabs), ('disabled-history', disabled)]:
            chain(name, slot, fn)

    # One safe account-row smoke per configuration: no account creation, import,
    # private-data view, network credentials or configuration edits.
    def account_agents():
        d.center('trail-address', 'browser', 'controls')
        d.center('browser-identity', 'controls', 'identity')
        p('identity/managed-agents', 'me-agents', 'identity', 'agents', 'center')
        p('agents/return-to-identity', 'agents-return', 'agents', 'identity', 'center')
        d.center('identity-close', 'identity', 'browser')

    chain('account-managed-agents', 'center', account_agents)


def summarize(row):
    summaries = {}
    for name in sorted(REQUIRED | row['targets'].keys()):
        samples = {p['slot']: p for p in row['targets'].get(name, [])}
        axes = {}
        for axis in ('x', 'y'):
            lo, hi = (samples.get(axis + side, {}) for side in ('-', '+'))
            # Never combine different scroll positions/geometries into a measured chord.
            ra, rb = lo.get('visibleAXRectPt'), hi.get('visibleAXRectPt')
            a, b = lo.get('tapPt'), hi.get('tapPt')
            stable = bool(ra and rb and all(abs(ra[k] - rb[k]) < .5 for k in ra))
            cross = 'y' if axis == 'x' else 'x'
            span = abs(a[axis] - b[axis]) if a and b and stable and a[cross] == b[cross] else None
            axes[axis] = {'comparableFrame': stable, 'sampleSpanPt': span,
                          'activatedSpanAtLeast44Pt': span is not None and span >= 44 and
                          lo.get('status') == hi.get('status') == 'activated'}
        expected = SLOTS if name in REQUIRED or name == 'agents/return-to-browser' else ('center',)
        if name.endswith('-disabled'):
            statuses = [samples.get(k, {}).get('status') for k in expected]
            state = ('disabled-confirmed' if all(s == 'disabled-confirmed' for s in statuses) else
                     'disabled-expected-unconfirmed' if all(s in {'disabled-confirmed',
                         'non-activating-AX-enabled-unavailable', 'disabled-expected-AX-not-exposed'} for s in statuses)
                     else 'incomplete-or-failed')
        else:
            state = ('activated-at-all-sampled-points' if all(samples.get(k, {}).get('status') == 'activated'
                     for k in expected) else 'incomplete-or-failed')
        summaries[name] = {'status': state, 'axes': axes}
    row['summary'] = summaries
    row['completed'] = not row['journeyErrors'] and all(
        s['status'] != 'incomplete-or-failed' for s in summaries.values())
    row['requiredActive44PtBothAxes'] = all(
        all(a['activatedSpanAtLeast44Pt'] for a in summaries[key]['axes'].values())
        for key in REQUIRED if not key.endswith('-disabled'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--case', action='append', choices=MATRIX, help='repeat to run selected rows only')
    args = parser.parse_args()
    udid = os.getenv('EXACT_SIM', '')
    if not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', udid):
        parser.error('EXACT_SIM must be the explicit, exclusively owned simulator UDID')
    d = Device(udid)
    report = {'schema': 'read13-native-coordinate-targets/1',
              'units': 'logical iOS points; visible regular AX rect and actual coordinate taps',
              'cases': {}, 'cleanup': {}, 'errors': []}
    trail = None
    old_size = old_appearance = None
    trusted = touched = False

    def interrupt(_sig, _frame):
        raise Interrupted('interrupted')

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupt)
    try:
        booted = payload(d.sim('list', 'devices', 'booted', '--json'))
        need(any(str(n.get('udid', '')).lower() == udid.lower() and n.get('state') == 'Booted'
                 for n in dicts(booted)), 'explicit-device-not-booted')
        need(d.stopped(), 'refusing-app-already-running')
        container = Path(d.sim('get_app_container', udid, APP, 'data'))
        need(container.is_absolute() and container.is_dir(), 'app-container-unavailable')
        trail = container / 'Library/Application Support/exact' / APP / 'data/read-trails.json'
        need(not trail.exists(), 'refusing-existing-trail-file')
        old_appearance, old_size = d.appearance(), d.size()
        report['initialPrefs'] = {'appearance': old_appearance, 'dynamicType': old_size}
        d.open()
        d.baseline(trail, check_contents=True)
        trusted = True
        d.stop()
        for name in dict.fromkeys(args.case or MATRIX):
            mode, size = MATRIX[name]
            row = {'requested': {'appearance': mode, 'dynamicType': size}, 'targets': {}, 'journeyErrors': []}
            report['cases'][name] = row
            try:
                touched = True  # a failed command may still have applied
                applied_size = d.size(size)
                applied_mode = d.appearance(mode)
                row['readback'] = {'appearance': applied_mode, 'dynamicType': applied_size}
                need((applied_mode, applied_size) == (mode, size), 'matrix-preference-readback-mismatch')
                d.open()
                survey(d, row)
                need(not trail.exists(), 'unexpected-persistent-trail')
            except Check as exc:
                row['journeyErrors'].append({'error': safe_error(exc)})
            finally:
                summarize(row)
                d.stop()
    except (Interrupted, Exception) as exc:
        report['errors'].append(safe_error(exc))
    finally:
        # Ignore a repeated interrupt while restoring; SIGKILL/host loss cannot be handled.
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, signal.SIG_IGN)
        cleanup = report['cleanup']

        def clean(key, fn):
            try:
                fn()
                cleanup[key] = 'verified'
            except Exception as exc:
                cleanup[key] = safe_error(exc)

        if d.opened:
            clean('preRestoreStopped', d.stop)
        if touched:
            clean('appearanceRestored', lambda: need(d.appearance(old_appearance) == old_appearance,
                                                     'appearance-restore-mismatch'))
            clean('dynamicTypeRestored', lambda: need(d.size(old_size) == old_size, 'dynamic-type-restore-mismatch'))
        if trusted:
            def verify_guest():
                d.open()
                d.baseline(trail, check_contents=True)
            clean('guestBrowserRestored', verify_guest)
        if touched:
            def verify_prefs():
                seen = {'appearance': d.appearance(), 'dynamicType': d.size()}
                report['finalPrefs'] = seen
                need(seen == report['initialPrefs'], 'final-preferences-mismatch')
            clean('finalPreferenceReadback', verify_prefs)
        if trusted or d.opened:
            clean('finalAppAndDriverSessionClosed', d.stop)
        report['ok'] = bool(report['cases']) and not report['errors'] and all(
            v == 'verified' for v in cleanup.values()) and all(row['completed'] for row in report['cases'].values())
        print(json.dumps(report, indent=2, allow_nan=False), flush=True)
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
