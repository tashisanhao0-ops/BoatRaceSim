#!/usr/bin/env python3
"""tools/test_push_notify.py — プッシュ通知の送信タイミングのテスト。

使い方: python3 tools/test_push_notify.py
  repo ルート（~/workspace/boat-sim）から実行すること。

検証すること（tools/send_push_notifications.py）:
  N1 締切のパース（HH:MM → 分。読めなければ None）。
  N2 R1：締切30分前から送る／31分前は送らない／締切ちょうどは送らない。
  N3 R>1：前レースの結果が入っていればすぐ送る（締切+3分でも）。
  N4 R>1：結果が無くても前レース締切+6分で送る／+5分では送らない。
  N5 R>1：前レースがレース一覧に無ければ送らない。
  N6 締切を過ぎたレースには送らない。
  N7 通知ペイロード：タイトル（場・R・締切）／本文（トップ買い目・確率・
     理由・展示前の注記）／URL（ディープリンク）／tag。
  N8 理由文：トップ40%だけ／注目（自信）だけ／両方／どちらでもない。
  N9 dedupKey の形（date|jcd|rno）。
"""
import importlib.util
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPEC = importlib.util.spec_from_file_location(
    "send_push_notifications",
    os.path.join(ROOT, "tools", "send_push_notifications.py"))
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def races(deadlines):
    """{rno: deadline} からレース一覧を作る。result は付けない。"""
    out = []
    for rno, dl in deadlines.items():
        out.append({"rno": rno, "deadline": dl})
    return out


def races_with_prev_result(deadlines, prev_rno, trifecta="1-2-3"):
    out = races(deadlines)
    for r in out:
        if r["rno"] == prev_rno:
            r["result"] = {"finish": [1, 2, 3, 4, 5, 6], "trifecta": trifecta, "payout": 1000}
    return out


def target(jcd="18", venue="徳山", rno=9, deadline="12:37", reasons=None, featured=None):
    return {"jcd": jcd, "venue": venue, "rno": rno, "deadline": deadline,
            "topCombo": "2-3-6", "topProb": 0.42,
            "reasons": reasons if reasons is not None else ["top40"],
            "featuredType": featured}


class TestDeadline(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(mod.deadline_minutes("12:37"), 757)
        self.assertEqual(mod.deadline_minutes("00:00"), 0)
        self.assertIsNone(mod.deadline_minutes("xx"))
        self.assertIsNone(mod.deadline_minutes(None))


class TestR1(unittest.TestCase):
    def test_30min_before_sends(self):
        # 締切 12:37、現在 12:07（30分前）→ 送る
        self.assertTrue(mod.is_due(target(rno=1, deadline="12:37"), [], 12 * 60 + 7))
    def test_31min_before_skips(self):
        self.assertFalse(mod.is_due(target(rno=1, deadline="12:37"), [], 12 * 60 + 6))
    def test_at_deadline_skips(self):
        self.assertFalse(mod.is_due(target(rno=1, deadline="12:37"), [], 12 * 60 + 37))


class TestPrevRace(unittest.TestCase):
    def test_result_present_sends_early(self):
        # 前レース（8R・締切12:08）の結果が入っていれば、12:11（+3分）で送る
        rs = races_with_prev_result({8: "12:08", 9: "12:37"}, 8)
        self.assertTrue(mod.is_due(target(rno=9), rs, 12 * 60 + 11))
    def test_no_result_grace_6min(self):
        rs = races({8: "12:08", 9: "12:37"})
        self.assertFalse(mod.is_due(target(rno=9), rs, 12 * 60 + 13))  # +5分
        self.assertTrue(mod.is_due(target(rno=9), rs, 12 * 60 + 14))   # +6分
    def test_no_prev_race_skips(self):
        # 前レースが一覧に無い（出走表が欠けている）→ 送らない
        rs = races({9: "12:37"})
        self.assertFalse(mod.is_due(target(rno=9), rs, 12 * 60 + 30))
    def test_after_deadline_skips(self):
        rs = races_with_prev_result({8: "12:08", 9: "12:37"}, 8)
        self.assertFalse(mod.is_due(target(rno=9), rs, 12 * 60 + 37))


class TestPayload(unittest.TestCase):
    def test_notification_shape(self):
        n = mod.build_notification(target())
        self.assertEqual(n["title"], "徳山 9R（締切12:37）")
        self.assertIn("トップ 2-3-6 42.0%", n["body"])
        self.assertIn("トップの買い目40%以上", n["body"])
        self.assertIn("展示前の予想です", n["body"])
        self.assertEqual(n["url"], "https://tashisanhao0-ops.github.io/BoatRaceSim/?jcd=18&rno=9")
        self.assertEqual(n["tag"], "boatrace-18-9")
    def test_reason_text(self):
        self.assertEqual(mod.reason_text(["top40"], None), "トップの買い目40%以上")
        self.assertEqual(mod.reason_text([], "confident"), "今日の注目レース（自信）")
        self.assertEqual(mod.reason_text([], "rough"), "今日の注目レース（荒れ）")
        self.assertEqual(mod.reason_text(["top40"], "confident"),
                         "トップの買い目40%以上・今日の注目レース（自信）")
        self.assertEqual(mod.reason_text([], None), "注目レース")
    def test_dedup_key(self):
        self.assertEqual(mod.dedup_key("2026-12-24", target()), "2026-12-24|18|9")


if __name__ == "__main__":
    unittest.main(verbosity=2)
