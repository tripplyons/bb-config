#!/usr/bin/env python3
"""Sync bb plugins with plugins/plugins.json.

export: write the installed plugins and their enabled state to the file.
apply:  install missing plugins, enable or disable each one to match, and
        update enabled ones. A path: plugin loads its dist/ in place, so it is
        rebuilt from source and reloaded when the build changes dist/.
        Git, npm, and catalog plugins update through `bb plugin update`.
        Built-in plugins update with bb itself.
The retired local Blackboard plugin keeps its database but stays disabled.
Other plugins absent from the file are left alone and reported.
"""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

FILE = Path(__file__).resolve().parent.parent / "plugins" / "plugins.json"


def bb(*args, capture=False):
    if capture:
        return subprocess.run(["bb", *args], check=True, capture_output=True, text=True).stdout
    subprocess.run(["bb", *args], check=True)


def installed():
    data = json.loads(bb("plugin", "list", "--json", capture=True))
    return {p["id"]: p for p in data["plugins"]}


def is_retired_blackboard(pid, plugin):
    """Only the local predecessor of Bots belongs to this migration."""
    return pid == "blackboard" and plugin["source"] == f"path:{FILE.parents[1] / 'bb-plugin-blackboard'}"


def export():
    plugins = {
        pid: {"source": p["source"], "enabled": p["enabled"]}
        for pid, p in sorted(installed().items())
        if not is_retired_blackboard(pid, p)
    }
    FILE.write_text(json.dumps(plugins, indent=2) + "\n")
    print(f"Wrote {len(plugins)} plugins to {FILE}")


def apply():
    wanted = json.loads(FILE.read_text())
    current = installed()
    retiring = "blackboard" in current and "blackboard" not in wanted and (
        is_retired_blackboard("blackboard", current["blackboard"])
        and wanted.get("bots", {}).get("enabled")
    )

    def check_idle():
        if json.loads(bb("blackboard", "runs", "--json", capture=True)):
            sys.exit("Blackboard is still running. Finish its work before switching to Bots.")

    if retiring and current["blackboard"]["enabled"]:
        check_idle()
    built = set()
    for pid, spec in wanted.items():
        if pid not in current:
            if spec["source"].startswith("path:"):
                build_local(pid, spec["source"])
                built.add(pid)
            print(f"Installing {pid} from {spec['source']}")
            bb("plugin", "install", spec["source"])
            current = installed()
            if pid not in current:
                sys.exit(f"{pid} is still missing after install")
        if current[pid]["enabled"] != spec["enabled"]:
            action = "enable" if spec["enabled"] else "disable"
            print(f"{action.capitalize()} {pid}")
            bb("plugin", action, pid)
    update({pid: spec for pid, spec in wanted.items() if pid not in built})
    for pid in sorted(set(current) - set(wanted)):
        if retiring and pid == "blackboard":
            # Never remove the database. Only disable after Bots installed successfully.
            if current[pid]["enabled"]:
                bots = installed().get("bots", {})
                if bots.get("status") != "running" or bots.get("source") != wanted["bots"]["source"]:
                    sys.exit("The configured Bots plugin did not start. Blackboard remains enabled.")
                check_idle()
                bb("plugin", "disable", pid)
            continue
        print(f"Not tracked: {pid} (run ./scripts/plugins.py export to add it)")


def dist_hash(path):
    """A hash of every file in dist/, so a rebuild that changes nothing skips the reload."""
    digest = hashlib.sha256()
    dist = path / "dist"
    for f in sorted(dist.rglob("*")) if dist.exists() else []:
        if f.is_file():
            digest.update(str(f.relative_to(dist)).encode())
            digest.update(f.read_bytes())
    return digest.hexdigest()


def build_local(pid, source):
    """A new path install needs the same dependencies and dist/ as a reload."""
    path = Path(source[len("path:"):])
    lock = path / "package-lock.json"
    installed_lock = path / "node_modules" / ".package-lock.json"
    if lock.exists() and (not installed_lock.exists() or lock.stat().st_mtime > installed_lock.stat().st_mtime):
        print(f"Installing dependencies of {pid}")
        subprocess.run(["npm", "ci", "--no-audit", "--no-fund"], cwd=path, check=True, stdout=subprocess.DEVNULL)
    before = dist_hash(path)
    bb("plugin", "build", str(path), capture=True)
    return dist_hash(path) != before


def update(wanted):
    enabled = {pid: spec for pid, spec in wanted.items() if spec["enabled"]}
    for pid, spec in enabled.items():
        if not spec["source"].startswith("path:"):
            continue
        if build_local(pid, spec["source"]):
            print(f"Rebuilt {pid}; reloading")
            bb("plugin", "reload", pid, capture=True)
    if any(not spec["source"].startswith(("builtin:", "path:")) for spec in enabled.values()):
        print("Updating git, npm, and catalog plugins")
        bb("plugin", "update", "--all", "--yes")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "export":
        export()
    elif cmd == "apply":
        apply()
    else:
        sys.exit("usage: plugins.py export|apply")
