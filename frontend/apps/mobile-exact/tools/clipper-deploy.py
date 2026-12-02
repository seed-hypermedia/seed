#!/usr/bin/env python3
"""Deploy tested main pushes that change Seed Exact, in order. Run from Clipper's launch agent."""
import datetime
import fcntl
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys

REPO = "seed-hypermedia/seed"
WORKFLOW = ".github/workflows/seed-exact.yml"
APP = "frontend/apps/mobile-exact"
ROOT = Path.home() / ".local" / "share" / "seed-exact-ci"
SEED = ROOT / "seed"
EXACT = ROOT / "exact"
STATE = ROOT / "delivery.json"


def output(*args, cwd=SEED):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def run(*args, cwd=SEED, **kwargs):
    subprocess.run(args, cwd=cwd, check=True, **kwargs)


def save(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state) + "\n")
    tmp.replace(STATE)


def status(sha, state, description, url):
    run("gh", "api", "--silent", f"repos/{REPO}/statuses/{sha}", "-f", f"state={state}",
        "-f", "context=TestFlight / Clipper", "-f", f"description={description}", "-f", f"target_url={url}")


def allocate_build(previous):
    # Same train as manual uploads: days since 2019, UTC hour, minute.
    now = datetime.datetime.now(datetime.timezone.utc).replace(second=0, microsecond=0)
    epoch = datetime.datetime(2019, 1, 1, tzinfo=datetime.timezone.utc)
    if previous:
        day, hour, minute = map(int, previous.split("."))
        last = epoch + datetime.timedelta(days=day, hours=hour, minutes=minute + 1)
        now = max(now, last)
    return f"{(now - epoch).days}.{now.hour}.{now.minute}"


def deliver(state):
    app = SEED / APP
    pin = (app / "exact.rev").read_text().strip()
    if output("git", "rev-parse", "HEAD", cwd=EXACT) != pin:
        run("git", "fetch", "origin", pin, cwd=EXACT)
        run("git", "checkout", "--detach", pin, cwd=EXACT)
    env = dict(os.environ, EXACT2=str(EXACT), EXACT=str(EXACT), BUILD_NUMBER=state["build"], VERIFY="1", UPLOAD="1")
    bun = env["BUN"]
    package = json.loads((app / "package.json").read_text())
    expected = package["packageManager"]
    if f"bun@{output(bun, '--version', cwd=app)}" != expected:
        raise ValueError(f"Install {expected} and update the launch agent's BUN setting")
    # Reserve an unused number on first entry. On restart, resume a previously accepted upload.
    while True:
        verify = ["node", "tools/testflight-verify.mjs", state["build"], package["version"]]
        probe = subprocess.run([*verify, "--exists"], cwd=app, env=env)
        if probe.returncode == 4:
            state["reserved"] = True
            save(state)
            break
        probe.check_returncode()
        if state.get("reserved"):
            run(*verify, cwd=app, env=env)
            return
        state["build"] = allocate_build(state["build"])
    env["BUILD_NUMBER"] = state["build"]
    run(bun, "install", "--frozen-lockfile", cwd=EXACT, env=env)
    run(bun, "install", "--frozen-lockfile", cwd=app, env=env)
    run(bun, "run", "test", cwd=app, env=env)
    run("./tools/testflight.sh", cwd=app, env=env)


def tick():
    run("git", "fetch", "--quiet", "origin", "refs/heads/main:refs/remotes/origin/main")
    if subprocess.run(["git", "cat-file", "-e", f"origin/main:{WORKFLOW}"], cwd=SEED,
                      stderr=subprocess.DEVNULL).returncode:
        return  # Armed before the PR merges.
    previous = json.loads(STATE.read_text()) if STATE.exists() else {}
    cursor = previous.get("attempt", [0])[0]
    # The commit whose app is on TestFlight. Older state files only record it as a successful sha.
    shipped = previous.get("shipped") or (previous.get("sha") if previous.get("phase") == "success" else None)
    endpoint = f"repos/{REPO}/actions/workflows/seed-exact.yml/runs?branch=main&event=push&per_page=100"
    candidates = []
    page = 1
    while True:
        jobs = json.loads(output("gh", "api", f"{endpoint}&page={page}"))["workflow_runs"]
        if not cursor:
            candidates = jobs[:1]  # A fresh installation starts with the current push.
            break
        candidates.extend(job for job in jobs if job["id"] >= cursor)
        if len(jobs) < 100 or any(job["id"] <= cursor for job in jobs):
            break
        page += 1
    for job in sorted(candidates, key=lambda job: job["id"]):
        if job["head_repository"]["full_name"] != REPO:
            continue
        attempt = [job["id"], job["run_attempt"]]
        if previous.get("reported") and (attempt == previous.get("attempt") or
                (job["head_sha"] == previous.get("sha") and previous["phase"] == "success")):
            continue
        if job["conclusion"] is None:
            return  # Wait for this push before processing a later one.
        if job["conclusion"] != "success":
            continue
        sha = job["head_sha"]
        if subprocess.run(["git", "merge-base", "--is-ancestor", sha, "origin/main"], cwd=SEED).returncode:
            continue
        manifest = json.loads(output("git", "show", f"{sha}:{APP}/app.json"))
        if manifest["app"]["id"] != "media.hyper.seed":
            continue
        if shipped and not subprocess.run(["git", "diff", "--quiet", shipped, sha, "--", APP], cwd=SEED).returncode:
            # The app is already on TestFlight as built from these files. Move past the push.
            previous = dict(previous, attempt=attempt, sha=sha, phase="unchanged", shipped=shipped, reported=True)
            save(previous)
            continue
        break
    else:
        return
    if previous.get("attempt") == attempt:
        state = previous
    else:
        state = dict(attempt=attempt, sha=sha, build=allocate_build(previous.get("build")), phase="pending",
                     shipped=shipped)
        save(state)
    if state["phase"] == "pending":
        status(sha, "pending", f"Building Seed Exact {state['build']}", job["html_url"])
        try:
            run("git", "checkout", "--quiet", "--detach", sha)
            deliver(state)
        except Exception as exc:
            print(f"TestFlight delivery failed: {exc}", file=sys.stderr, flush=True)
            state["phase"] = "failure"
        else:
            state["phase"] = "success"
            state["shipped"] = sha
        save(state)
    if not state.get("reported"):
        message = ("Available to internal testers" if state["phase"] == "success" else "Delivery failed")
        status(sha, state["phase"], f"{message}: {state['build']}", job["html_url"])
        state["reported"] = True
        save(state)
        if state["phase"] == "success":
            # The signed build lives on TestFlight. Keep the logs and reusable compiler cache.
            out = SEED / APP / "target/testflight" / state["build"]
            for name in ("Seed.xcarchive", "unpacked", "unsigned.dSYM", "export"):
                if (out / name).is_dir():
                    shutil.rmtree(out / name)
            (out / "unsigned.ipa").unlink(missing_ok=True)


if __name__ == "__main__":
    with (ROOT / "worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        tick()
