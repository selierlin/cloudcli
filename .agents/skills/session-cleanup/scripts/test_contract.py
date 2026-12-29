"""仅使用临时台账与 SQLite，purge 只走干跑。"""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import inventory
import ledger
import purge


class Contract(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "test.db"
        db = sqlite3.connect(self.db)
        db.executescript("""
            create table sessions(session_id, provider, provider_session_id, custom_name,
                jsonl_path, isArchived, isPinned, parent_session_id, forked_from_session_id, updated_at);
            create table superseded_provider_sessions(session_id,provider_session_id,jsonl_path);
            insert into sessions values('same-one','pi','ses_alpha',null,null,1,1,null,null,1);
            insert into sessions values('same-two','pi','ses_beta',null,null,0,1,null,null,1);
        """)
        shared = self.root / "shared"
        shared.touch()
        db.execute("update sessions set jsonl_path=?", (str(shared),))
        db.commit()
        db.close()
        self.run_dir = self.root / "run"
        self.run_dir.mkdir()
        ledger.save_run(self.run_dir, dict(scope="all", run_id="run", db=str(self.db),
                                            db_total=2, db_archived=1, inventory_at="now"))
        ledger.append(self.run_dir, dict(ev="add", sid="same-one", turns=1, archived=True))
        ledger.append(self.run_dir, dict(ev="add", sid="same-two", turns=1, archived=False,
                                         parent_sid="same-one", fork_parent="same-one"))

    def cli(self, *args, script="ledger", fail=False):
        if script == "ledger":
            args += ("--root", self.root, "--run-id", "run")
        result = subprocess.run([sys.executable, Path(__file__).with_name(script + ".py"), *args],
                                capture_output=True, text=True, env=dict(os.environ, HOME=str(self.root)))
        self.assertEqual(bool(result.returncode), fail, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result.stderr if fail else result.stdout

    def mark(self, finding, fail=False):
        (self.run_dir / "input").write_text(json.dumps(finding))
        return self.cli("mark", "--from", "input", fail=fail)

    def test_validation(self):
        for bad in ([], {"sid": 1}, {"sid": None}, {"turns": 2}):
            self.assertIn("拒绝入库", self.mark(bad, True))
        keep = dict(sid="same-one", read="1-1/1", verdict="keep", value="v", why_not="w",
                    next_action="n", evidence=[dict(turns="1", quote="q")])
        self.mark(keep, True)
        self.mark(dict(keep, sid="same-two"))
        blocked = dict(sid="same-one", verdict="blocked", reason="r", read="0-0/0")
        self.mark(dict(blocked, delete_after=False), True)
        self.mark(blocked)
        self.assertFalse(ledger.validate(dict(blocked, verdict="discard"), {"turns": 0}))

    def test_progress_and_replay(self):
        def land(sid, target, fail=False):
            self.cli("land", "--sid", sid, "--target", target, "--file", "x.md", fail=fail)

        land("same-one", "db:a", True)
        plans = [dict(kind="case", target=t, title="t", summary="s") for t in ("db:a", "db:a", "db:b")]
        plans[-1]["action"] = "update"
        finding = dict(sid="same-one", verdict="sediment", value="v", read="1-1/1",
                       evidence=[dict(turns="1", quote="q")], sediments=plans)
        self.mark(finding, True)
        plans[-1]["existing"] = "old"
        self.mark(finding)
        land("same", "db:a", True)
        land("same-one", "db:c", True)
        land("same-o", "db:a")
        result = self.cli("result")
        for word in ("已落计划 2/3", "沉淀待核", "置顶待删"):
            self.assertIn(word, result)
        child = json.loads(self.cli("next"))["batch"][0]
        self.assertEqual(child["fork_context"], child["parent_context"])
        self.assertTrue(child["parent_context"]["lands"])
        land("same-one", "db:b")
        result = self.cli("result")
        self.assertIn("3 条目 → 2 文件", result)
        self.assertNotIn("沉淀待核", result)
        self.cli("report")
        self.assertIn("existing: old", (self.run_dir / "report.md").read_text())
        ledger.append(self.run_dir, dict(ev="verdict", sid="same-one", verdict="discard",
                                         turns=33, archived=False, lands=[]))
        row = ledger.replay(self.run_dir)["same-one"]
        self.assertTrue(row["archived"])
        self.assertEqual((row["turns"], len(row["lands"])), (1, 2))
        self.assertFalse({"sediments", "value"} & row.keys())

    def test_read(self):
        path = self.root / "transcript"
        self.assertIn("--db", ledger.read_cmd(".", dict(provider="opencode", jsonl_path=str(path), sid="x")))
        for text, n in [("", 0), ("bad\nnull\n{}", -1),
                        ('bad\n{"type":"message","role":"user","content":"ok"}', 1)]:
            path.write_text(text)
            self.assertEqual(inventory.turns_and_first(str(path), "generic")[0], n)

    def test_purge_preview(self):
        targets = self.root / "targets"
        args = ("--db", self.db, "--targets", targets, "--no-zcode", "--no-opencode",
                "--no-openclaw", "--no-traecli", "--no-dsh")
        targets.write_text("same")
        self.assertIn("歧义", self.cli(*args, script="purge", fail=True))
        targets.write_text("# comment\nsame-one")
        preview = self.cli(*args, script="purge")
        for word in ("--confirm", "非目标会话", "same-one [pi]"):
            self.assertIn(word, preview)
        targets.write_text("same-two")
        other = self.cli(*args, script="purge")
        self.assertNotEqual(preview.split("--confirm ")[1], other.split("--confirm ")[1])
        store = self.root / "zcode.db"
        db = sqlite3.connect(store)
        db.executescript("create table session(id); insert into session values('same-two-store');")
        db.close()
        args = [arg for arg in args if arg != "--no-zcode"]
        self.assertIn("歧义", self.cli(*args, "--zcode-db", store, script="purge", fail=True))
        for invalid in (targets, self.root, self.db):
            with self.assertRaises(SystemExit):
                purge.check_backup(invalid, self.db)
        copy = self.root / "backup"
        copy.write_bytes(self.db.read_bytes())
        purge.check_backup(copy, self.db)

    def test_refs(self):
        (self.root / "refs.md").write_text("s: pi:ses_alpha\ns: codex:ses_beta")
        result = self.cli("--db", self.db, "--bank", self.root, "--no-dict", script="sediment_refs")
        self.assertIn("跨 provider 冲突", result)
        self.assertIn("精确命中会话 1", result)


if __name__ == "__main__":
    unittest.main()
