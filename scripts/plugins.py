#!/usr/bin/env python3
"""Sync bb plugins with plugins/plugins.json.

export: write the installed plugins and their enabled state to the file.
apply:  install missing plugins, enable or disable each one to match, and
        update enabled ones. A path: plugin loads its dist/ in place, so it is
        rebuilt from source and reloaded when the build changes dist/.
        Git, npm, and catalog plugins update through `bb plugin update`.
        Built-in plugins update with bb itself.
Plugins installed in bb but absent from the file are left alone and reported.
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


def export():
    plugins = {
        pid: {"source": p["source"], "enabled": p["enabled"]}
        for pid, p in sorted(installed().items())
    }
    FILE.write_text(json.dumps(plugins, indent=2) + "\n")
    print(f"Wrote {len(plugins)} plugins to {FILE}")


def apply():
    wanted = json.loads(FILE.read_text())
    current = installed()
    for pid, spec in wanted.items():
        if pid not in current:
            print(f"Installing {pid} from {spec['source']}")
            bb("plugin", "install", spec["source"])
            current = installed()
            if pid not in current:
                sys.exit(f"{pid} is still missing after install")
        if current[pid]["enabled"] != spec["enabled"]:
            action = "enable" if spec["enabled"] else "disable"
            print(f"{action.capitalize()} {pid}")
            bb("plugin", action, pid)
    update(wanted)
    for pid in sorted(set(current) - set(wanted)):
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


def update(wanted):
    enabled = {pid: spec for pid, spec in wanted.items() if spec["enabled"]}
    for pid, spec in enabled.items():
        if not spec["source"].startswith("path:"):
            continue
        path = Path(spec["source"][len("path:"):])
        lock = path / "package-lock.json"
        installed_lock = path / "node_modules" / ".package-lock.json"
        if lock.exists() and (not installed_lock.exists() or lock.stat().st_mtime > installed_lock.stat().st_mtime):
            print(f"Installing dependencies of {pid}")
            subprocess.run(["npm", "ci", "--no-audit", "--no-fund"], cwd=path, check=True, stdout=subprocess.DEVNULL)
        before = dist_hash(path)
        bb("plugin", "build", str(path), capture=True)
        if dist_hash(path) != before:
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
