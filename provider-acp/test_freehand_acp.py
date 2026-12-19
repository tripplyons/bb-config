"""Offline regression test using the installed freehand-ai tool's Python."""

import json
import os
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from freehand_acp import BBServer


class EffortTest(unittest.TestCase):
    def test_resume(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, FREEHAND_HOME=tmp):
            settings = Path(tmp) / "config.json"
            settings.write_text('{"reasoning_effort":"medium"}')
            params = {"cwd": tmp, "mcpServers": []}
            model = "gpt-6.3-astra"
            with closing(BBServer(lambda _: None, {"model": model, "reasoning_effort": "max"})) as server:
                sid = server.open(params, load=False)["sessionId"]
            params["sessionId"] = sid
            saved = Path(tmp) / "sessions" / sid / "config.json"
            original = saved.read_bytes()
            for effort in ("low", "medium", "high", "xhigh", "max", None):
                overrides = {"reasoning_effort": effort} if effort else {}
                with closing(BBServer(lambda _: None, overrides)) as server:
                    server.open(params, load=True)
                    agent = server.sessions[sid].ctl.agent
                    body = agent.provider.body(agent, plan=True)
                    self.assertEqual(body["model"], model)
                    self.assertEqual(body["reasoning"]["effort"], effort or "max")
                self.assertEqual(saved.read_bytes(), original)
                self.assertEqual(json.loads(settings.read_text()), {"reasoning_effort": "medium"})


if __name__ == "__main__":
    unittest.main()
