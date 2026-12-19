#!/usr/bin/env python3
"""Resolve local launchers before BB starts them in a thread's directory."""

import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parent
agents = json.loads((root / "custom-agents.json").read_text())
for agent in agents:
    if agent["command"].startswith("./"):
        agent["command"] = str((root / agent["command"]).resolve(strict=True))

subprocess.run(["bb", "plugin", "config", "provider-acp", "set", "customAgents",
                json.dumps(agents, separators=(",", ":"))], check=True)
