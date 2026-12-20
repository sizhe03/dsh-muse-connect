"""Exercises Windows user DPAPI with synthetic records only."""
import json
import logging
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vendor/bridge/muse2api"))
import account_vault
from diagnostics import SafeLog
from store import Store


class VaultTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.root / "accounts.json"
        self.cfg = SimpleNamespace(accounts_file=str(self.path), tasks_file=str(self.root / "tasks.json"))
        self.row = {"id": "fixture", "cookies": {"hatch_sess": "private-session"},
                    "proxy": {"password": "private-pass"}, "label": "测试账号"}
        self.legacy = json.dumps([self.row]).encode()

    def check_disk(self):
        self.assertEqual(list(self.root.iterdir()), [self.path])
        raw = self.path.read_bytes()
        self.assertEqual(json.loads(raw)["schema"], account_vault.SCHEMA)
        for value in (b"private-", b"hatch_sess", b"cookies", b"password"):
            self.assertNotIn(value, raw)

    def test_legacy_migration_and_reopen(self):
        self.path.write_bytes(self.legacy)
        db = Store(self.cfg)
        self.check_disk()
        self.assertEqual(db.accounts[0]["label"], self.row["label"])
        self.assertEqual(Store(self.cfg).accounts[0]["proxy"], self.row["proxy"])
        db.update_account("fixture", cookies={"hatch_sess": "private-renewal"})
        db.touch_keepalive("fixture")
        self.check_disk()
        self.assertEqual(Store(self.cfg).accounts[0]["cookies"]["hatch_sess"], "private-renewal")

    def test_no_automatic_replacement_on_corrupt_or_wrong_user_data(self):
        for bad in [b"invalid", b'{"schema":"unknown"}', b'[{}]',
                    b'{"schema":"dsh-muse-connect/accounts/dpapi-user/v1","protected":"eA=="}']:
            self.path.write_bytes(bad)
            with self.assertRaises(account_vault.AccountProtectionError):
                Store(self.cfg)
            self.assertEqual(self.path.read_bytes(),bad)
        self.path.write_bytes(self.legacy)
        Store(self.cfg)
        protected = self.path.read_bytes()
        with patch.object(account_vault, "_dpapi", side_effect=account_vault.AccountProtectionError("unavailable")):
            with self.assertRaises(account_vault.AccountProtectionError):
                Store(self.cfg)
        self.assertEqual(self.path.read_bytes(),protected)

    def test_failed_migration_preserves_original_and_no_plaintext_backup(self):
        self.path.write_bytes(self.legacy)
        with patch.object(account_vault, "_dpapi", side_effect=[b"sealed", b"wrong"]):
            with self.assertRaises(account_vault.AccountProtectionError):
                Store(self.cfg)
        self.assertEqual(self.path.read_bytes(), self.legacy)
        with patch("store.os.replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                Store(self.cfg)
        self.assertEqual(self.path.read_bytes(), self.legacy)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_account_removal_persists_and_failed_writes_do_not_change_membership(self):
        db = Store(self.cfg)
        aid = db.add_account({"hatch_sess":"private-session"})["id"]
        keep = db.add_account({"hatch_sess":"private-other"})["id"]
        self.check_disk()
        with patch("store.os.replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                db.delete_account(aid)
            with self.assertRaises(OSError):
                db.add_account({"hatch_sess":"private-failed"})
        self.assertEqual(len(db.accounts), 2)
        self.assertTrue(db.delete_account(aid))
        self.assertIsNone(db.update_account(aid,cookies={"hatch_sess":"private-stale"}))
        self.assertEqual([a["id"] for a in Store(self.cfg).accounts], [keep])
        self.assertTrue(db.delete_account(keep))
        self.assertEqual(Store(self.cfg).accounts, [])
        self.check_disk()

    def test_redaction_before_logging(self):
        secret = "private-secret"
        for msg in ["hatch_gw=%s", "__Host-hatch_one_tap=%s", "Bearer %s", 'cookies={"a":"%s"}',
                    "https://user:%s@proxy.example", "raw %s"]:
            rec = logging.LogRecord("fixture", logging.ERROR, "", 0, msg, (secret,), None)
            SafeLog(SimpleNamespace(api_key=secret if msg=="raw %s" else "")).filter(rec)
            self.assertNotIn(secret, rec.getMessage())


if __name__ == "__main__":
    unittest.main()
