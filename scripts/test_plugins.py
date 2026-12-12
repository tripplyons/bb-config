"""Exercise the local transition without touching the user's BB install."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import plugins
else:
    import plugins


class Migration(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        config = root / "plugins/plugins.json"
        config.parent.mkdir()
        self.bots = root / "bb-plugin-bots"
        self.bots.mkdir()
        self.spec = {"source": f"path:{self.bots}", "enabled": True}
        config.write_text(json.dumps({"bots": self.spec}))
        self.old = {"source": f"path:{root / 'bb-plugin-blackboard'}", "enabled": True}
        self.registry = {"blackboard": self.old}
        self.calls = []
        self.active = False
        self.healthy = True
        mock = patch.multiple(plugins, FILE=config, installed=lambda: self.registry, bb=self.bb)
        mock.start()
        self.addCleanup(mock.stop)

    def bb(self, *args, capture=False):
        self.calls.append(args)
        if args == ("blackboard", "runs", "--json"):
            return '[{"id":"r1"}]' if self.active else "[]"
        if args == ("plugin", "build", str(self.bots)):
            return ""
        if args == ("plugin", "install", self.spec["source"]):
            self.registry["bots"] = dict(self.spec, status="running" if self.healthy else "failed")
        elif args == ("plugin", "disable", "blackboard"):
            self.old["enabled"] = False
        else:
            self.fail(f"Unexpected BB call {args}")

    def test_stops_before_any_changes_if_work_is_active(self):
        self.active = True
        with self.assertRaisesRegex(SystemExit, "still running"):
            plugins.apply()
        self.assertEqual(self.calls, [("blackboard", "runs", "--json")])

    def test_failed_replacement_preserves_blackboard(self):
        self.healthy = False
        with self.assertRaisesRegex(SystemExit, "remains enabled"):
            plugins.apply()
        self.assertTrue(self.old["enabled"])

    def test_build_install_disable_in_order_and_export_only_bots(self):
        plugins.apply()
        plugins.apply()
        self.assertEqual([a[1] for a in self.calls if a[0] == "plugin"],
                         ["build", "install", "disable", "build"])
        self.assertFalse(self.old["enabled"])
        plugins.export()
        self.assertEqual(json.loads(plugins.FILE.read_text()), {"bots": self.spec})

    def test_unrelated_plugin_with_same_id_is_untouched(self):
        self.old["source"] = "npm:another-blackboard"
        plugins.apply()
        plugins.export()
        self.assertTrue(self.old["enabled"])
        self.assertEqual(json.loads(plugins.FILE.read_text())["blackboard"], self.old)
