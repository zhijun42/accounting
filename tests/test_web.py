from dataclasses import replace
from pathlib import Path
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch
import json
import os
import re
import sqlite3
import tempfile
import unittest

from accounting.database import Database
from accounting.importers import Record, Statement, finalize
from accounting.ingest import import_statements, issue
from accounting.review import add_item
from accounting.read_cache import ReadCache
from accounting.web import (
    APIError,
    LocalServer,
    backup_database,
    bill_detail,
    category_detail,
    category_rows,
    category_spending,
    category_usage,
    create_category,
    delete_category,
    history_rows,
    list_bills,
    update_bill,
    update_category,
)


def fictional_statements():
    first = Record(
        "alipay",
        "fictional-account",
        {"headers": ["商品"], "values": ["虚构商品"]},
        {"line_start": 2, "line_end": 2},
        "fictional-june",
        None,
        "2026-06-01T04:00:00Z",
        "second",
        1200,
        "outflow",
        "餐饮美食",
        "虚构商品 <script> 100%",
        "虚构商户",
        "交易成功",
        "outflow",
    )
    second = replace(
        first,
        transaction_id="fictional-september",
        description="虚构秋日商品",
        occurred_at="2026-09-01T04:00:00Z",
        payload={"description": "秋日"},
    )
    third = replace(
        first,
        transaction_id="fictional-october",
        description="虚构十月商品",
        occurred_at="2026-10-01T04:00:00Z",
        payload={"description": "十月"},
    )
    return [
        finalize(
            Statement(
                Path("fictional.csv"),
                "fictional-hash",
                "alipay",
                [first, second, third],
                {"warnings": []},
            )
        )
    ]


class ReviewFixture(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "test.sqlite3"
        self.db = Database(self.path)
        import_statements(self.db, fictional_statements())
        self.bill_id = self.db.connection.execute(
            "SELECT id FROM bills ORDER BY paid_at LIMIT 1"
        ).fetchone()[0]
        self.category_id = self.db.connection.execute(
            "SELECT id FROM categories WHERE name = '餐饮美食'"
        ).fetchone()[0]

    def tearDown(self):
        self.db.close()
        self.directory.cleanup()

    def expense(self, **extra):
        return {
            "revision": 1,
            "kind": "expense",
            "category_id": self.category_id,
            "personal_base_cents": 1200,
            "confirm": True,
            **extra,
        }


class ReviewTests(ReviewFixture):
    def ai_check(self, topic="nature"):
        with self.db.batch("ai", "fictional-reviewer", "虚构逐笔判断") as batch_id:
            add_item(self.db, self.bill_id, topic, "虚构信息不足，等待本人核对", None, [], batch_id)

    def test_pending_splits_by_ai_decisions_even_without_bill_edits(self):
        self.assertEqual(
            list_bills(self.db.connection, {"status": "ai_reviewed_pending"})["total"], 0
        )
        self.ai_check()
        self.ai_check("category")
        reviewed = list_bills(self.db.connection, {"status": "ai_reviewed_pending"})
        self.assertEqual(reviewed["total"], 1)
        self.assertEqual(reviewed["items"][0]["id"], self.bill_id)
        self.assertIs(reviewed["items"][0]["ai_reviewed"], True)
        self.assertEqual(reviewed["items"][0]["kind"], "pending")
        self.assertIsNone(reviewed["items"][0]["category_id"])
        self.assertEqual(reviewed["summary"]["pending"], 3)
        self.assertEqual(reviewed["summary"]["ai_reviewed_pending"], 1)
        self.assertEqual(reviewed["summary"]["ai_unreviewed_pending"], 2)
        unseen = list_bills(self.db.connection, {"status": "ai_unreviewed_pending"})
        self.assertEqual(unseen["total"], 2)
        self.assertIs(unseen["items"][0]["ai_reviewed"], False)
        pending = list_bills(self.db.connection, {"status": "pending"})
        self.assertEqual(pending["total"], 3)
        self.assertEqual({row["ai_reviewed"] for row in pending["items"]}, {True, False})
        self.assertIs(bill_detail(self.db.connection, self.bill_id)["bill"]["ai_reviewed"], True)

    def test_category_and_unrelated_ai_edits_do_not_imply_an_ai_check(self):
        self.ai_check("matching")
        with self.db.batch("ai", "fictional-helper", "虚构备注修改并非逐笔检查"):
            self.db.connection.execute(
                "UPDATE bills SET notes='虚构备注',revision=revision+1 WHERE id=?", (self.bill_id,)
            )
        result = update_bill(self.db, self.bill_id, {**self.expense(confirm=False), "revision": 2})
        self.assertIsNotNone(result["bill"]["category_id"])
        self.assertIs(result["bill"]["ai_reviewed"], False)
        self.assertEqual(
            list_bills(self.db.connection, {"status": "ai_unreviewed_pending"})["total"], 3
        )
        with self.assertRaises(APIError):
            update_bill(self.db, self.bill_id, {"revision": 3, "ai_reviewed": True})

    def test_user_confirmation_leaves_pending_but_preserves_ai_history_after_restart(self):
        self.ai_check()
        result = update_bill(self.db, self.bill_id, self.expense())
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")
        self.assertIs(result["bill"]["ai_reviewed"], True)
        self.assertFalse(result["review_items"])
        reopened = Database(self.path, readonly=True)
        try:
            self.assertEqual(
                list_bills(reopened.connection, {"status": "ai_reviewed_pending"})["total"], 0
            )
            self.assertEqual(
                list_bills(reopened.connection, {"status": "ai_unreviewed_pending"})["total"], 2
            )
            self.assertEqual(list_bills(reopened.connection, {"status": "confirmed"})["total"], 1)
            self.assertIs(
                bill_detail(reopened.connection, self.bill_id)["bill"]["ai_reviewed"], True
            )
        finally:
            reopened.close()

    def test_ai_filters_compose_with_scope_search_pagination_and_soft_deletion(self):
        self.ai_check()
        expenses = list_bills(
            self.db.connection, {"status": "ai_reviewed_pending", "kind": "expense"}
        )
        self.assertEqual(expenses["summary"]["ai_reviewed_pending"], 0)
        pending = list_bills(
            self.db.connection, {"status": "ai_reviewed_pending", "kind": "pending"}
        )
        self.assertEqual(pending["summary"]["ai_reviewed_pending"], 1)
        for parameters in (
            {"start": "2026-09-01"},
            {"provider": "wechat"},
            {"q": "不存在的商户"},
            {"kind": "expense"},
            {"page": "2"},
        ):
            with self.subTest(parameters=parameters):
                result = list_bills(
                    self.db.connection, {"status": "ai_reviewed_pending", **parameters}
                )
                self.assertFalse(result["items"])
        self.assertEqual(
            list_bills(self.db.connection, {"status": "ai_reviewed_pending", "q": "%"})["total"], 1
        )
        with self.db.batch("user", "fictional-user", "虚构软删除"):
            self.db.connection.execute(
                "UPDATE bills SET deleted_at='2026-10-11T00:00:00Z',revision=revision+1 WHERE id=?",
                (self.bill_id,),
            )
        result = list_bills(self.db.connection, {"status": "ai_reviewed_pending"})
        self.assertEqual(result["total"], 0)
        self.assertEqual(result["summary"]["ai_reviewed_pending"], 0)

    def test_date_scope_and_pagination_are_explicit(self):
        full_year = list_bills(self.db.connection, {})
        self.assertEqual(full_year["total"], 3)
        self.assertEqual(full_year["summary"]["pending"], 3)
        self.assertEqual(list_bills(self.db.connection, {"end": "2026-09-30"})["total"], 2)
        for parameters in (
            {"start": "2026-02-30"},
            {"page": "no"},
            {"provider": "unknown"},
            {"status": "unknown"},
        ):
            with self.subTest(parameters=parameters), self.assertRaises(APIError):
                list_bills(self.db.connection, parameters)

    def test_search_treats_wildcards_literally(self):
        self.assertEqual(list_bills(self.db.connection, {"q": "%"})["total"], 1)
        self.assertEqual(list_bills(self.db.connection, {"q": "_"})["total"], 0)

    def test_income_is_hidden_without_deleting_raw_bills_or_audit(self):
        raw = [
            dict(row) for row in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")
        ]
        result = update_bill(
            self.db,
            self.bill_id,
            {"revision": 1, "kind": "income", "direction": "inflow", "confirm": True},
        )
        self.assertEqual(result["bill"]["kind"], "income")
        self.ai_check()
        all_rows = list_bills(self.db.connection, {})
        self.assertEqual(all_rows["total"], 2)
        self.assertEqual(all_rows["summary"]["total"], 2)
        self.assertEqual(all_rows["summary"]["confirmed"], 0)
        self.assertEqual(all_rows["summary"]["ai_reviewed_pending"], 0)
        self.assertEqual(list_bills(self.db.connection, {"kind": "income"})["total"], 0)
        self.assertEqual(list_bills(self.db.connection, {"q": "100%"})["total"], 0)
        with self.assertRaises(APIError) as raised:
            bill_detail(self.db.connection, self.bill_id)
        self.assertEqual(raised.exception.status, 404)
        self.assertFalse(history_rows(self.db.connection))
        self.assertEqual(
            raw,
            [
                dict(row)
                for row in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")
            ],
        )
        self.assertEqual(self.db.connection.execute("SELECT COUNT(*) FROM bills").fetchone()[0], 3)
        self.assertGreater(len(history_rows(self.db.connection, self.bill_id)), 1)

    def test_pending_income_text_is_not_a_business_decision(self):
        first = fictional_statements()[0].records[0]
        records = [
            replace(
                first,
                transaction_id="fictional-yield",
                description="余额宝-2026.08.01-收益发放",
                direction="none",
                category="投资理财",
            ),
            replace(
                first,
                transaction_id="fictional-principal",
                description="余额宝-转出到余额",
                direction="none",
                category="投资理财",
            ),
            replace(
                first, transaction_id="fictional-refund", description="虚构退款", direction="inflow"
            ),
            replace(
                first,
                transaction_id="fictional-receipt",
                description="虚构用途未明收款",
                direction="inflow",
                category="转账红包",
            ),
            replace(
                first,
                transaction_id="fictional-human-decision",
                description="余额宝-2026.08.02-收益发放",
                direction="none",
                category="投资理财",
            ),
            replace(
                first,
                transaction_id="fictional-source-income",
                description="虚构明确收入",
                direction="inflow",
                category="收入",
            ),
        ]
        bank = [
            replace(
                first,
                provider="icbc",
                transaction_id="fictional-interest",
                description="利息",
                direction="inflow",
                category=None,
            ),
            replace(
                first,
                provider="icbc",
                transaction_id="fictional-deposit",
                description="银联入账",
                direction="inflow",
                category=None,
            ),
        ]
        import_statements(
            self.db,
            [
                finalize(
                    Statement(
                        Path("fictional-income.csv"), "fictional-income-hash", "alipay", records
                    )
                ),
                finalize(
                    Statement(Path("fictional-bank.csv"), "fictional-bank-hash", "icbc", bank)
                ),
            ],
        )
        ids = {
            row["transaction_id"]: row["id"]
            for row in self.db.connection.execute("SELECT id,transaction_id FROM bill_details")
        }
        hidden_id = ids["fictional-yield"]
        update_bill(self.db, hidden_id, {"revision": 1, "description": "虚构改名的收益"})
        update_bill(
            self.db, self.bill_id, {"revision": 1, "description": "余额宝-2026.08.03-收益发放"}
        )
        update_bill(
            self.db,
            ids["fictional-human-decision"],
            self.expense(direction="outflow", confirm=False),
        )
        changes = self.db.connection.total_changes
        result = list_bills(self.db.connection, {})
        visible = {row["id"] for row in result["items"]}
        for identifier in ("fictional-yield", "fictional-interest", "fictional-source-income"):
            self.assertIn(ids[identifier], visible)
        for identifier in (
            "fictional-principal",
            "fictional-refund",
            "fictional-receipt",
            "fictional-human-decision",
            "fictional-deposit",
        ):
            self.assertIn(ids[identifier], visible)
        self.assertIn(self.bill_id, visible)
        self.assertEqual(result["total"], 11)
        self.assertEqual(result["summary"]["pending"], 11)
        self.assertEqual(list_bills(self.db.connection, {"q": "虚构改名的收益"})["total"], 1)
        self.assertEqual(self.db.connection.total_changes, changes)
        self.assertEqual(
            self.db.connection.execute(
                "SELECT kind FROM bills WHERE id=?", (hidden_id,)
            ).fetchone()[0],
            "pending",
        )

    def test_hidden_income_is_filtered_before_pagination(self):
        first = fictional_statements()[0].records[0]
        records = [
            replace(
                first,
                transaction_id=f"fictional-income-{index}",
                category="收入",
                direction="inflow",
            )
            for index in range(60)
        ]
        import_statements(
            self.db,
            [
                finalize(
                    Statement(
                        Path("fictional-many-income.csv"),
                        "fictional-many-income",
                        "alipay",
                        records,
                    )
                )
            ],
        )
        self.assertEqual(list_bills(self.db.connection, {})["total"], 63)
        for row in self.db.connection.execute(
            "SELECT id,revision FROM bill_details WHERE transaction_id LIKE 'fictional-income-%'"
        ).fetchall():
            update_bill(self.db, row["id"], {"revision": row["revision"], "kind": "income"})
        result = list_bills(self.db.connection, {})
        self.assertEqual(result["total"], 3)
        self.assertEqual(len(result["items"]), 3)
        self.assertEqual(result["summary"]["total"], 3)
        self.assertFalse(list_bills(self.db.connection, {"page": "2"})["items"])

    def test_internal_transfer_save_hides_the_bill_without_changing_raw_or_amount(self):
        raw = [
            tuple(r) for r in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")
        ]
        result = update_bill(
            self.db, self.bill_id, {"revision": 1, "kind": "internal_transfer", "direction": "none"}
        )
        self.assertEqual(
            (result["bill"]["kind"], result["bill"]["amount_cents"]), ("internal_transfer", 1200)
        )
        self.assertEqual(list_bills(self.db.connection, {})["total"], 2)
        self.assertEqual(list_bills(self.db.connection, {"kind": "internal_transfer"})["total"], 0)
        self.assertFalse(history_rows(self.db.connection))
        self.assertTrue(history_rows(self.db.connection, self.bill_id))
        with self.assertRaises(APIError) as raised:
            bill_detail(self.db.connection, self.bill_id)
        self.assertEqual(raised.exception.status, 404)
        self.assertEqual(
            raw,
            [tuple(r) for r in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")],
        )

    def test_raw_only_review_history_is_not_hidden_by_a_null_bill_id(self):
        raw_id = self.db.connection.execute("SELECT id FROM raw_records LIMIT 1").fetchone()[0]
        with self.db.batch("ai", "fictional-reviewer", "虚构原始来源问题"):
            issue(self.db, None, raw_id, "parsing", "虚构未关联原始记录问题")
        self.assertEqual(len(history_rows(self.db.connection)), 1)

    def test_unclassified_filter_excludes_non_consumption_and_composes_with_review_filters(self):
        first = fictional_statements()[0].records[0]
        labels = ("expense", "categorized", "income", "refund", "internal_transfer", "deleted")
        records = [
            replace(
                first, transaction_id="fictional-filter-" + label, description="虚构筛选-" + label
            )
            for label in labels
        ]
        import_statements(
            self.db,
            [
                finalize(
                    Statement(
                        Path("fictional-filter.csv"),
                        "fictional-filter-hash",
                        "alipay",
                        records,
                        {"warnings": []},
                    )
                )
            ],
        )
        ids = {
            row["description"]: row["id"]
            for row in self.db.connection.execute("SELECT id,description FROM bills")
        }
        update_bill(self.db, ids["虚构筛选-expense"], self.expense(category_id=None, confirm=False))
        update_bill(self.db, ids["虚构筛选-categorized"], self.expense())
        for kind in ("income", "refund", "internal_transfer"):
            update_bill(
                self.db,
                ids["虚构筛选-" + kind],
                {"revision": 1, "kind": kind, "direction": "inflow", "confirm": True},
            )
        with self.db.batch("user", "fictional-user", "虚构软删除"):
            self.db.connection.execute(
                "UPDATE bills SET deleted_at='2026-10-11T00:00:00Z',revision=revision+1 WHERE id=?",
                (ids["虚构筛选-deleted"],),
            )
        self.ai_check()
        result = list_bills(self.db.connection, {"category": "unclassified"})
        self.assertEqual(result["total"], 4)
        self.assertEqual(result["summary"]["total"], 4)
        self.assertEqual(result["summary"]["ai_reviewed_pending"], 1)
        self.assertTrue(
            all(
                row["category_id"] is None and row["kind"] in {"pending", "expense"}
                for row in result["items"]
            )
        )
        self.assertEqual(
            list_bills(self.db.connection, {"category": "unclassified", "kind": "expense"})[
                "total"
            ],
            1,
        )
        self.assertEqual(
            list_bills(
                self.db.connection, {"category": "unclassified", "status": "ai_reviewed_pending"}
            )["total"],
            1,
        )
        self.assertEqual(
            list_bills(
                self.db.connection, {"category": "unclassified", "status": "ai_unreviewed_pending"}
            )["total"],
            3,
        )
        self.assertEqual(
            list_bills(self.db.connection, {"category": "categorized", "status": "confirmed"})[
                "total"
            ],
            1,
        )
        for parameters in (
            {"provider": "wechat"},
            {"kind": "income"},
            {"status": "confirmed"},
            {"q": "不存在"},
            {"page": "2"},
        ):
            with self.subTest(parameters=parameters):
                self.assertFalse(
                    list_bills(self.db.connection, {"category": "unclassified", **parameters})[
                        "items"
                    ]
                )
        self.assertEqual(
            list_bills(self.db.connection, {"category": "unclassified", "start": "2026-09-01"})[
                "total"
            ],
            2,
        )
        with self.assertRaises(APIError):
            list_bills(self.db.connection, {"category": "unknown"})

    def test_title_edit_is_audited_searchable_and_leaves_raw_and_review_state_unchanged(self):
        old = bill_detail(self.db.connection, self.bill_id)["bill"]
        raw = [
            dict(row) for row in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")
        ]
        result = update_bill(
            self.db, self.bill_id, {"revision": 1, "description": "  虚构脱口秀  "}
        )
        self.assertEqual(result["bill"]["description"], "虚构脱口秀")
        for field in (
            "kind",
            "category_id",
            "amount_cents",
            "paid_at",
            "usage_date",
            "personal_base_cents",
            "review_status",
            "classification_locked",
        ):
            self.assertEqual(result["bill"][field], old[field])
        self.assertEqual(result["history"][0]["before"]["description"], old["description"])
        self.assertEqual(result["history"][0]["after"]["description"], "虚构脱口秀")
        self.assertEqual(result["history"][0]["actor_type"], "user")
        self.assertEqual(
            raw,
            [
                dict(row)
                for row in self.db.connection.execute("SELECT * FROM raw_records ORDER BY id")
            ],
        )
        self.assertEqual(
            list_bills(self.db.connection, {"q": "虚构脱口秀"})["items"][0]["id"], self.bill_id
        )
        self.assertEqual(list_bills(self.db.connection, {"q": "100%"})["total"], 0)
        reopened = Database(self.path, readonly=True)
        try:
            self.assertEqual(
                bill_detail(reopened.connection, self.bill_id)["bill"]["description"], "虚构脱口秀"
            )
        finally:
            reopened.close()
        unchanged = update_bill(
            self.db, self.bill_id, {"revision": 2, "description": " 虚构脱口秀 "}
        )
        self.assertEqual(unchanged["bill"]["revision"], 2)
        self.assertEqual(len(unchanged["history"]), len(result["history"]))
        with self.assertRaises(APIError) as raised:
            update_bill(self.db, self.bill_id, {"revision": 1, "description": "过期的标题"})
        self.assertEqual(raised.exception.status, 409)

    def test_invalid_title_does_not_write_bill_or_audit(self):
        old = bill_detail(self.db.connection, self.bill_id)
        counts = {
            table: self.db.connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("updates", "change_batches")
        }
        for title in (None, False, 12, [], {}, "", " \n\t", "字" * 501):
            with self.subTest(title=title), self.assertRaises(APIError):
                update_bill(self.db, self.bill_id, {"revision": 1, "description": title})
        self.assertEqual(bill_detail(self.db.connection, self.bill_id), old)
        for table, count in counts.items():
            self.assertEqual(
                self.db.connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], count
            )

    def test_title_only_edit_preserves_confirmed_classification(self):
        confirmed = update_bill(self.db, self.bill_id, self.expense())
        result = update_bill(
            self.db, self.bill_id, {"revision": 2, "description": "虚构已确认的新标题"}
        )
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")
        self.assertEqual(result["bill"]["classification_locked"], 1)
        self.assertEqual(result["bill"]["category_id"], confirmed["bill"]["category_id"])

    def test_confirm_persists_date_category_lock_and_audit(self):
        raw_before = self.db.connection.execute(
            "SELECT raw_payload_json FROM raw_records ORDER BY id"
        ).fetchall()
        result = update_bill(
            self.db, self.bill_id, self.expense(usage_date="2026-10-15", notes="虚构活动")
        )
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")
        self.assertEqual(result["bill"]["classification_locked"], 1)
        self.assertEqual(result["bill"]["usage_date"], "2026-10-15")
        self.assertEqual(result["bill"]["revision"], 2)
        self.assertFalse(result["review_items"])
        audit = result["history"][0]
        self.assertEqual(audit["actor_type"], "user")
        self.assertEqual(audit["before"]["kind"], "pending")
        self.assertEqual(audit["after"]["category_path"], "餐饮美食")
        self.assertEqual(
            raw_before,
            self.db.connection.execute(
                "SELECT raw_payload_json FROM raw_records ORDER BY id"
            ).fetchall(),
        )
        self.assertEqual(list_bills(self.db.connection, {"status": "confirmed"})["total"], 1)
        reopened = Database(self.path, readonly=True)
        try:
            self.assertEqual(
                bill_detail(reopened.connection, self.bill_id)["bill"]["notes"], "虚构活动"
            )
        finally:
            reopened.close()

    def test_draft_is_not_confirmation_and_noop_has_no_new_update(self):
        draft = update_bill(
            self.db, self.bill_id, self.expense(confirm=False, personal_base_cents=None)
        )
        self.assertEqual(draft["bill"]["review_status"], "pending")
        self.assertEqual(draft["bill"]["classification_locked"], 0)
        self.assertIsNone(draft["bill"]["personal_base_cents"])
        self.assertTrue(draft["review_items"])
        count = self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0]
        result = update_bill(self.db, self.bill_id, {"revision": 2})
        self.assertEqual(result["bill"]["revision"], 2)
        self.assertEqual(
            self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0], count
        )

    def test_confirm_defaults_blank_share_to_full_amount_and_audits_it(self):
        result = update_bill(self.db, self.bill_id, self.expense(personal_base_cents=None))
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")
        self.assertEqual(result["bill"]["personal_base_cents"], 1200)
        self.assertEqual(result["bill"]["classification_locked"], 1)
        audit = result["history"][0]
        self.assertIsNone(audit["before"]["personal_base_cents"])
        self.assertEqual(audit["after"]["personal_base_cents"], 1200)
        self.assertEqual(
            self.db.connection.execute(
                "SELECT personal_net_cents FROM personal_expenses WHERE id=?", (self.bill_id,)
            ).fetchone()[0],
            1200,
        )

    def test_confirm_defaults_omitted_share_without_requiring_an_extra_input(self):
        payload = self.expense()
        del payload["personal_base_cents"]
        result = update_bill(self.db, self.bill_id, payload)
        self.assertEqual(result["bill"]["personal_base_cents"], 1200)
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")

    def test_confirm_preserves_a_previously_saved_partial_share(self):
        update_bill(self.db, self.bill_id, self.expense(confirm=False, personal_base_cents=29))
        result = update_bill(self.db, self.bill_id, {"revision": 2, "confirm": True})
        self.assertEqual(result["bill"]["personal_base_cents"], 29)
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")

    def test_confirm_preserves_explicit_zero_share(self):
        result = update_bill(self.db, self.bill_id, self.expense(personal_base_cents=0))
        self.assertEqual(result["bill"]["personal_base_cents"], 0)
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")

    def test_clearing_share_on_a_confirmed_bill_restores_the_full_amount_default(self):
        update_bill(self.db, self.bill_id, self.expense(personal_base_cents=29))
        result = update_bill(self.db, self.bill_id, {"revision": 2, "personal_base_cents": None})
        self.assertEqual(result["bill"]["personal_base_cents"], 1200)
        self.assertEqual(result["bill"]["review_status"], "user_confirmed")

    def test_invalid_confirmation_rolls_back_batch_and_log(self):
        original = {
            table: self.db.connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("updates", "change_batches")
        }
        for payload in (
            {"revision": 1, "confirm": True},
            self.expense(category_id=None),
            self.expense(direction="inflow", personal_base_cents=None),
        ):
            with self.subTest(payload=payload), self.assertRaises(APIError):
                update_bill(self.db, self.bill_id, payload)
        for table, count in original.items():
            self.assertEqual(
                self.db.connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], count
            )

    def test_stale_revision_is_conflict_not_overwrite(self):
        update_bill(self.db, self.bill_id, {"revision": 1, "notes": "第一份修改"})
        with self.assertRaises(APIError) as raised:
            update_bill(self.db, self.bill_id, {"revision": 1, "notes": "过期修改"})
        self.assertEqual(raised.exception.status, 409)
        self.assertEqual(
            bill_detail(self.db.connection, self.bill_id)["bill"]["notes"], "第一份修改"
        )

    def test_category_creation_is_two_levels_and_audited(self):
        root = create_category(self.db, {"name": "虚构运动"})["id"]
        child = create_category(self.db, {"name": "虚构攀岩", "parent_id": root})["id"]
        for payload in ({"name": "虚构三级", "parent_id": child}, {"name": ""}):
            with self.subTest(payload=payload), self.assertRaises(APIError):
                create_category(self.db, payload)
        for payload in ({"name": "其他"}, {"name": "虚构运动"}):
            with self.subTest(payload=payload), self.assertRaises(sqlite3.IntegrityError):
                create_category(self.db, payload)
        self.assertEqual(
            self.db.connection.execute(
                "SELECT COUNT(*) FROM updates WHERE entity_id IN (?,?)", (root, child)
            ).fetchone()[0],
            2,
        )

    def test_money_dates_exclusions_and_unknown_fields_are_validated(self):
        invalid = [
            self.expense(personal_base_cents=True),
            self.expense(personal_base_cents=1201),
            self.expense(usage_date="2026-02-30"),
            self.expense(inclusion_status="excluded"),
            {"revision": 1, "amount_cents": 10},
            {"revision": True},
            {"revision": 1, "kind": "income", "category_id": self.category_id},
        ]
        for payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(APIError):
                update_bill(self.db, self.bill_id, payload)
        excluded = update_bill(
            self.db,
            self.bill_id,
            self.expense(inclusion_status="excluded", exclusion_reason="虚构垫付"),
        )
        self.assertEqual(excluded["bill"]["inclusion_status"], "excluded")
        self.assertEqual(
            self.db.connection.execute("SELECT COUNT(*) FROM personal_expenses").fetchone()[0], 0
        )

    def test_refund_can_correct_direction_without_overwriting_source(self):
        result = update_bill(
            self.db,
            self.bill_id,
            {"revision": 1, "kind": "refund", "direction": "inflow", "confirm": True},
        )
        self.assertEqual(result["bill"]["direction"], "inflow")
        self.assertEqual(result["sources"][0]["direction"], "outflow")

    def test_backup_is_independent_and_complete(self):
        backup = backup_database(self.path)
        update_bill(self.db, self.bill_id, {"revision": 1, "notes": "备份之后的修改"})
        copy = Database(backup, readonly=True)
        try:
            self.assertIsNone(bill_detail(copy.connection, self.bill_id)["bill"]["notes"])
            self.assertEqual(copy.connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        finally:
            copy.close()


class CategoryTests(ReviewFixture):
    def test_usage_counts_pending_and_archived_bills_under_both_child_and_root(self):
        child = create_category(self.db, {"name": "虚构小类", "parent_id": self.category_id})["id"]
        unused = create_category(self.db, {"name": "虚构未使用大类"})["id"]
        first, second, *_ = [
            row[0] for row in self.db.connection.execute("SELECT id FROM bills ORDER BY paid_at")
        ]
        update_bill(self.db, first, self.expense(category_id=child, confirm=False))
        update_bill(self.db, second, self.expense(category_id=child, usage_date="2027-01-01"))
        with self.db.batch("user", "fictional", "虚构归档"):
            self.db.connection.execute(
                "UPDATE bills SET deleted_at='2027-01-02T00:00:00Z', "
                "revision=revision+1 WHERE id=?",
                (second,),
            )
        usage = category_usage(self.db.connection)
        self.assertEqual((usage[self.category_id], usage[child], usage[unused]), (2, 2, 0))
        self.assertEqual(
            usage[self.category_id],
            category_detail(self.db.connection, self.category_id)["bill_count"],
        )

    def category(self, identifier):
        return category_detail(self.db.connection, identifier)["category"]

    def remove(self, identifier, replacement=None):
        preview = category_detail(self.db.connection, identifier)
        return delete_category(
            self.db,
            identifier,
            {"delete_token": preview["delete_token"], "replacement_id": replacement},
        )

    def test_rename_root_and_child_and_reparent_keep_bill_identity_and_audit(self):
        child = create_category(self.db, {"name": "虚构小类", "parent_id": self.category_id})["id"]
        target = create_category(self.db, {"name": "虚构新大类"})["id"]
        update_bill(self.db, self.bill_id, self.expense(category_id=child))
        before = dict(
            self.db.connection.execute("SELECT * FROM bills WHERE id=?", (self.bill_id,)).fetchone()
        )
        update_category(self.db, self.category_id, {"name": "虚构餐饮", "revision": 1})
        result = update_category(
            self.db, child, {"name": "虚构早餐", "parent_id": target, "revision": 1}
        )
        self.assertEqual(self.category(child)["parent_name"], "虚构新大类")
        self.assertEqual(self.category(child)["name"], "虚构早餐")
        self.assertEqual(self.category(child)["revision"], 2)
        self.assertTrue(any(c["id"] == child for c in result["categories"]))
        self.assertEqual(
            before,
            dict(
                self.db.connection.execute(
                    "SELECT * FROM bills WHERE id=?", (self.bill_id,)
                ).fetchone()
            ),
        )
        logs = history_rows(self.db.connection)
        self.assertEqual(logs[0]["entity_table"], "categories")
        self.assertEqual(logs[0]["before"]["parent_id"], self.category_id)
        self.assertEqual(logs[0]["after"]["parent_id"], target)
        self.assertEqual(logs[0]["actor_type"], "user")

    def test_invalid_or_stale_edits_rollback_without_audit(self):
        child = create_category(self.db, {"name": "虚构小类", "parent_id": self.category_id})["id"]
        update_category(self.db, self.category_id, {"name": "虚构更新", "revision": 1})
        before = self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0]
        invalid = [
            (self.category_id, {"name": "过期", "revision": 1}),
            (self.category_id, {"name": "", "revision": 2}),
            (self.category_id, {"name": "字" * 41, "revision": 2}),
            (self.category_id, {"name": "三级", "parent_id": child, "revision": 2}),
            (child, {"name": "三级", "parent_id": child, "revision": 1}),
            (child, {"name": "无上级", "parent_id": None, "revision": 1}),
            (child, {"name": "无效", "parent_id": "missing", "revision": 1}),
            (child, {"name": "未知", "revision": True}),
        ]
        for identifier, payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(APIError):
                update_category(self.db, identifier, payload)
        with self.assertRaises(sqlite3.IntegrityError):
            update_category(self.db, child, {"name": "其他", "revision": 1})
        with self.assertRaises(sqlite3.IntegrityError):
            create_category(self.db, {"name": "虚构更新"})
        self.assertEqual(
            self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0], before
        )

    def test_delete_empty_root_cascades_children_and_can_recreate_same_names(self):
        root = create_category(self.db, {"name": "虚构运动"})["id"]
        child = create_category(self.db, {"name": "虚构游泳", "parent_id": root})["id"]
        self.assertEqual(category_detail(self.db.connection, root)["child_count"], 1)
        self.remove(root)
        self.assertFalse(
            {root, child}.intersection(c["id"] for c in category_rows(self.db.connection))
        )
        self.assertEqual(
            self.db.connection.execute(
                "SELECT COUNT(*) FROM categories WHERE id IN (?,?)", (root, child)
            ).fetchone()[0],
            2,
        )
        with self.assertRaises(APIError):
            category_spending(self.db.connection, root)
        with self.assertRaises(APIError):
            create_category(self.db, {"name": "虚构三级", "parent_id": root})
        self.assertEqual(create_category(self.db, {"name": "虚构运动"})["id"], root)
        self.assertEqual(
            create_category(self.db, {"name": "虚构游泳", "parent_id": root})["id"], child
        )

    def test_used_root_requires_replacement_and_preserves_locked_and_archived_bills(self):
        child = create_category(self.db, {"name": "虚构早餐", "parent_id": self.category_id})["id"]
        target = create_category(self.db, {"name": "虚构食物"})["id"]
        ids = [r[0] for r in self.db.connection.execute("SELECT id FROM bills ORDER BY paid_at")]
        update_bill(self.db, ids[0], self.expense(usage_date="2026-11-08"))
        update_bill(self.db, ids[1], self.expense(category_id=child, personal_base_cents=600))
        with self.db.batch("user", "fictional", "虚构归档"):
            self.db.connection.execute(
                "UPDATE bills SET deleted_at='2026-10-13T00:00:00Z', "
                "revision=revision+1 WHERE id=?",
                (ids[1],),
            )
        before = {r["id"]: dict(r) for r in self.db.connection.execute("SELECT * FROM bills")}
        raw = [dict(r) for r in self.db.connection.execute("SELECT * FROM raw_records")]
        old_history = history_rows(self.db.connection, ids[0])
        preview = category_detail(self.db.connection, self.category_id)
        self.assertEqual((preview["bill_count"], preview["archived_bill_count"]), (2, 1))
        with self.assertRaises(APIError):
            self.remove(self.category_id)
        with self.assertRaises(APIError):
            self.remove(self.category_id, child)
        self.remove(self.category_id, target)
        for identifier in ids[:2]:
            after = dict(
                self.db.connection.execute(
                    "SELECT * FROM bills WHERE id=?", (identifier,)
                ).fetchone()
            )
            expected = {
                **before[identifier],
                "category_id": target,
                "revision": before[identifier]["revision"] + 1,
                "updated_at": after["updated_at"],
            }
            self.assertEqual(after, expected)
        self.assertEqual(
            raw, [dict(r) for r in self.db.connection.execute("SELECT * FROM raw_records")]
        )
        history = history_rows(self.db.connection, ids[0])
        self.assertEqual(history[1:], old_history)
        self.assertEqual(history[0]["before"]["category_path"], "餐饮美食")
        self.assertEqual(history[0]["after"]["category_path"], "虚构食物")
        self.db.validate()

    def test_delete_child_can_move_to_parent_without_removing_siblings(self):
        child = create_category(self.db, {"name": "虚构早餐", "parent_id": self.category_id})["id"]
        sibling = create_category(self.db, {"name": "虚构午餐", "parent_id": self.category_id})[
            "id"
        ]
        update_bill(self.db, self.bill_id, self.expense(category_id=child))
        self.remove(child, self.category_id)
        self.assertEqual(
            bill_detail(self.db.connection, self.bill_id)["bill"]["category_id"], self.category_id
        )
        self.assertEqual(self.category(sibling)["parent_id"], self.category_id)

    def test_stale_delete_preview_rejects_changed_bill_and_new_child(self):
        update_bill(self.db, self.bill_id, self.expense())
        target = create_category(self.db, {"name": "虚构迁移"})["id"]
        for change in ("bill", "child"):
            preview = category_detail(self.db.connection, self.category_id)
            if change == "bill":
                update_bill(self.db, self.bill_id, {"revision": 2, "notes": "另一窗口修改"})
            else:
                create_category(self.db, {"name": "虚构新小类", "parent_id": self.category_id})
            before = self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0]
            with self.assertRaises(APIError) as raised:
                delete_category(
                    self.db,
                    self.category_id,
                    {"delete_token": preview["delete_token"], "replacement_id": target},
                )
            self.assertEqual(raised.exception.status, 409)
            self.assertEqual(
                self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0], before
            )
            self.assertEqual(
                bill_detail(self.db.connection, self.bill_id)["bill"]["category_id"],
                self.category_id,
            )

    def test_category_spending_includes_children_and_all_dates_sorted_by_usage_date(self):
        child = create_category(self.db, {"name": "虚构早餐", "parent_id": self.category_id})["id"]
        ids = [r[0] for r in self.db.connection.execute("SELECT id FROM bills ORDER BY paid_at")]
        update_bill(self.db, ids[0], self.expense(usage_date="2026-11-08"))
        update_bill(self.db, ids[1], self.expense(category_id=child, personal_base_cents=600))
        update_bill(self.db, ids[2], self.expense())
        audits = self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0]
        result = category_spending(self.db.connection, self.category_id)
        self.assertEqual([r["id"] for r in result["records"]], [ids[0], ids[2], ids[1]])
        self.assertEqual(result["total_cents"], 3000)
        self.assertEqual(result["records"][0]["effective_usage_date"], "2026-11-08")
        self.assertEqual(result["records"][0]["counterparty"], "虚构商户")
        self.assertEqual(
            [r["id"] for r in category_spending(self.db.connection, child)["records"]], [ids[1]]
        )
        self.assertEqual(
            self.db.connection.execute("SELECT COUNT(*) FROM updates").fetchone()[0], audits
        )
        update_bill(
            self.db,
            ids[2],
            {"revision": 2, "inclusion_status": "excluded", "exclusion_reason": "虚构不纳入"},
        )
        self.assertEqual(
            category_spending(self.db.connection, self.category_id)["total_cents"], 1800
        )


class HTTPTests(ReviewFixture):
    def setUp(self):
        super().setUp()
        self.server = LocalServer(self.path, 0)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        super().tearDown()

    def request(self, path, payload=None, headers=None):
        defaults = {"Origin": self.base}
        if payload is not None:
            defaults.update(
                {"Content-Type": "application/json", "X-Accounting-CSRF": self.server.csrf_token}
            )
        defaults.update(headers or {})
        request = Request(
            self.base + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers=defaults,
        )
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_bulk_confirmation_uses_exact_page_and_leaves_questions_pending(self):
        source = fictional_statements()[0].records[0]
        records = [
            replace(
                source,
                transaction_id=f"page-test-{i}",
                occurred_at="2026-06-02T04:00:00Z",
                payload={"number": i},
            )
            for i in range(50)
        ]
        import_statements(
            self.db,
            [finalize(Statement(Path("test.csv"), "test-hash", "alipay", records))],
        )
        eligible = self.db.connection.execute(
            "SELECT id FROM bills ORDER BY paid_at DESC, id DESC LIMIT 2"
        ).fetchall()
        confirmed_id, skipped_id = (row["id"] for row in eligible)
        update_bill(self.db, confirmed_id, self.expense(confirm=False, personal_base_cents=None))
        update_bill(self.db, skipped_id, self.expense(confirm=False))
        update_bill(self.db, self.bill_id, self.expense(confirm=False, personal_base_cents=200))
        with self.db.batch("ai", "test", "虚构分摊问题") as batch_id:
            add_item(self.db, skipped_id, "personal_share", "请核对金额", None, [], batch_id)

        query = "?page=1&status=pending"
        endpoint = "/api/bills/confirm-page" + query
        items = json.loads(self.request("/api/bills" + query)[2])["items"]
        self.assertEqual(len(items), 50)
        self.assertTrue(items[0]["bulk_confirmable"])
        self.assertFalse(items[1]["bulk_confirmable"])
        payload = {
            "items": [
                {key: row[key] for key in ("id", "revision", "bulk_confirmable")} for row in items
            ]
        }
        self.assertEqual(self.request(endpoint, payload, {"X-Accounting-CSRF": ""})[0], 403)
        self.assertEqual(self.request(endpoint, {"items": payload["items"][:-1]})[0], 409)
        status, _, body = self.request(endpoint, payload)
        self.assertEqual(status, 200)
        ids = {row["id"] for row in items}
        self.assertNotIn(self.bill_id, ids)
        confirmed = sum(row["bulk_confirmable"] for row in items)
        self.assertEqual(json.loads(body), {"confirmed": confirmed, "skipped": 50 - confirmed})
        self.assertEqual(self.request(endpoint, payload)[0], 409)
        for identifier in (confirmed_id, skipped_id, self.bill_id):
            row = bill_detail(self.db.connection, identifier)["bill"]
            expected = identifier in ids and identifier != skipped_id
            self.assertEqual(row["review_status"], "user_confirmed" if expected else "pending")
        confirmed_bill = bill_detail(self.db.connection, confirmed_id)
        self.assertEqual(confirmed_bill["bill"]["personal_base_cents"], 1200)
        self.assertEqual(confirmed_bill["bill"]["classification_locked"], 1)
        self.assertEqual(confirmed_bill["history"][0]["reason"], "本人批量确认本页账单")
        self.assertTrue(bill_detail(self.db.connection, skipped_id)["review_items"])

    def test_bulk_confirmation_refuses_to_apply_when_questions_arrive_after_loading(self):
        update_bill(self.db, self.bill_id, self.expense(confirm=False))
        rows = json.loads(self.request("/api/bills")[2])["items"]
        items = [{key: row[key] for key in ("id", "revision", "bulk_confirmable")} for row in rows]
        with self.db.batch("ai", "test", "虚构退款问题") as batch_id:
            add_item(self.db, self.bill_id, "refund_allocation", "请核对退款", None, [], batch_id)
        self.assertEqual(self.request("/api/bills/confirm-page", {"items": items})[0], 409)
        self.assertEqual(
            bill_detail(self.db.connection, self.bill_id)["bill"]["review_status"], "pending"
        )

    def test_static_assets_have_no_store_and_strict_csp(self):
        status, _, html = self.request("/")
        self.assertEqual(status, 200, "Run make build-ui before HTTP tests")
        assets = re.findall(r'(?:src|href)="(/assets/[^\"]+)"', html.decode())
        self.assertTrue(any(path.endswith(".js") for path in assets))
        self.assertTrue(any(path.endswith(".css") for path in assets))
        for path in ("/", *assets):
            status, headers, body = self.request(path)
            self.assertEqual(status, 200)
            self.assertTrue(body)
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])

    def test_repeated_reads_reuse_results_until_another_connection_writes(self):
        path = "/api/bills?status=ai_reviewed_pending"
        with patch("accounting.web.list_bills", wraps=list_bills) as query:
            status, headers, original = self.request(path)
            self.assertEqual(status, 200)
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.assertEqual(self.request(path)[2], original)
            self.assertEqual(query.call_count, 1)
            self.assertEqual(
                self.request(path, headers={"Origin": "https://untrusted.example"})[0], 403
            )
            self.assertEqual(json.loads(original)["total"], 0)
            with self.db.batch("ai", "test", "虚构核对") as batch_id:
                add_item(self.db, self.bill_id, "nature", "读过账单", None, [], batch_id)
            self.assertEqual(json.loads(self.request(path)[2])["total"], 1)
            self.assertEqual(query.call_count, 2)
            self.assertEqual(json.loads(self.request("/api/bills?status=confirmed")[2])["total"], 0)
            self.assertEqual(query.call_count, 3)

    def test_cache_detects_a_wal_commit_and_rejects_a_racing_fill(self):
        self.db.connection.execute("PRAGMA journal_mode=WAL")
        cache = ReadCache(self.path)
        try:
            key = ("bills", ())
            generation, _ = cache.lookup(key)
            original_mtime = self.path.stat().st_mtime_ns
            update_bill(self.db, self.bill_id, {"revision": 1, "notes": "虚构并发更新"})
            self.assertEqual(self.path.stat().st_mtime_ns, original_mtime)
            cache.remember(key, generation, b"old response")
            next_generation, body = cache.lookup(key)
            self.assertIsNone(body)
            self.assertGreater(next_generation, generation)
            cache.remember(key, next_generation, b"new response")
            self.assertEqual(cache.lookup(key)[1], b"new response")
        finally:
            cache.close()

    def test_replacing_database_invalidates_cached_response(self):
        path = "/api/bills/" + self.bill_id
        self.assertIsNone(json.loads(self.request(path)[2])["bill"]["notes"])
        replacement = self.path.with_name("replacement.sqlite3")
        copy = Database(replacement)
        try:
            self.db.connection.backup(copy.connection)
            update_bill(copy, self.bill_id, {"revision": 1, "notes": "虚构恢复副本"})
        finally:
            copy.close()
        self.db.close()
        os.replace(replacement, self.path)
        self.db = Database(self.path)
        self.assertEqual(json.loads(self.request(path)[2])["bill"]["notes"], "虚构恢复副本")

    def test_static_routes_do_not_expose_source_or_private_files(self):
        for path in (
            "/assets/../../schema.sql",
            "/assets/%2e%2e/web.py",
            "/assets/missing.js",
            "/src/App.tsx",
            "/data/accounting.sqlite3",
            "/app.js",
            "/api/missing",
            "/categories/../../data/accounting.sqlite3",
            "/categories/unknown/extra",
            "/history",
        ):
            with self.subTest(path=path):
                self.assertEqual(self.request(path)[0], 404)

    def test_ui_routes_support_direct_links_and_refresh_without_api_fallback(self):
        home = self.request("/")[2]
        for path in (
            "/overview?month=2026-09&day=21",
            "/bills?status=confirmed&page=2",
            "/categories",
            "/categories/" + self.category_id,
            "/update-history",
        ):
            with self.subTest(path=path):
                status, headers, body = self.request(path)
                self.assertEqual(status, 200)
                self.assertIn("text/html", headers["Content-Type"])
                self.assertEqual(body, home)
        self.assertEqual(self.request("/overview", {})[0], 404)

    def test_cross_site_and_rebinding_and_missing_token_are_rejected(self):
        for headers in (
            {"Origin": "https://untrusted.example"},
            {"Host": "untrusted.example"},
            {"Sec-Fetch-Site": "cross-site"},
        ):
            with self.subTest(headers=headers):
                self.assertEqual(self.request("/api/bills", headers=headers)[0], 403)
        self.assertEqual(
            self.request("/api/categories", {"name": "虚构分类"}, {"X-Accounting-CSRF": ""})[0], 403
        )

    def test_http_write_persists_and_stale_tab_returns_conflict(self):
        endpoint = "/api/bills/" + self.bill_id
        status, _, body = self.request(endpoint, self.expense())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["bill"]["review_status"], "user_confirmed")
        self.assertEqual(self.request(endpoint, self.expense())[0], 409)
        self.assertEqual(self.request("/api/categories", {"name": "其他"})[0], 422)
        self.assertEqual(self.request("/api/categories", {"name": "虚构分类"})[0], 200)
        self.assertEqual(self.request("/api/history")[0], 200)

    def test_category_management_endpoints_are_versioned_and_protected(self):
        endpoint = "/api/categories/" + self.category_id
        status, _, body = self.request(endpoint)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["bill_count"], 0)
        self.assertEqual(
            self.request(
                endpoint, {"name": "虚构新名称", "revision": 1}, {"X-Accounting-CSRF": ""}
            )[0],
            403,
        )
        self.assertEqual(self.request(endpoint, {"name": "虚构新名称", "revision": 1})[0], 200)
        self.assertEqual(self.request(endpoint, {"name": "过期", "revision": 1})[0], 409)
        self.assertEqual(self.request(endpoint + "/spending")[0], 200)
        preview = json.loads(self.request(endpoint)[2])
        payload = {"delete_token": preview["delete_token"]}
        self.assertEqual(
            self.request(endpoint + "/delete", payload, {"Origin": "https://untrusted.example"})[0],
            403,
        )
        self.assertEqual(self.request(endpoint + "/delete", payload)[0], 200)
        self.assertEqual(self.request(endpoint)[0], 404)
        self.assertEqual(self.request(endpoint + "/spending")[0], 404)
        self.assertEqual(self.request(endpoint + "/delete")[0], 404)

    def test_spending_read_endpoint_validates_month_and_reuses_security(self):
        update_bill(self.db, self.bill_id, self.expense(usage_date="2026-09-11"))
        status, _, body = self.request("/api/spending?month=2026-09")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertEqual(data["total_cents"], 1200)
        self.assertEqual(data["records"][0]["effective_usage_date"], "2026-09-11")
        self.assertNotIn("payload", data["records"][0])
        self.assertEqual(self.request("/api/spending?month=invalid")[0], 400)
        self.assertEqual(self.request("/api/spending", {})[0], 404)
        self.assertEqual(
            self.request("/api/spending", headers={"Origin": "https://evil.example"})[0], 403
        )

    def test_annual_spending_endpoint_uses_usage_year_and_validates_period(self):
        update_bill(self.db, self.bill_id, self.expense(usage_date="2027-02-11"))
        status, _, body = self.request("/api/spending?year=2027")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertEqual(data["year"], "2027")
        self.assertEqual(data["total_cents"], 1200)
        self.assertEqual(data["months"][1]["amount_cents"], 1200)
        self.assertEqual(data["available_years"], ["2027", "2026"])
        self.assertNotIn("payload", data["records"][0])
        self.assertEqual(json.loads(self.request("/api/spending?year=2026")[2])["total_cents"], 0)
        self.assertEqual(self.request("/api/spending?year=invalid")[0], 400)
        self.assertEqual(self.request("/api/spending?year=2026&month=2026-09")[0], 400)
        self.assertEqual(self.request("/api/spending?year=2026", {})[0], 404)
        self.assertEqual(
            self.request("/api/spending?year=2026", headers={"Origin": "https://evil.example"})[0],
            403,
        )

    def test_monthly_filter_save_is_protected_persistent_and_versioned(self):
        update_bill(self.db, self.bill_id, self.expense(usage_date="2026-09-11"))
        endpoint = "/api/spending-filter"
        payload = {"month": "2026-09", "revision": 0, "excluded_bill_ids": [self.bill_id]}
        self.assertEqual(self.request(endpoint, payload, {"X-Accounting-CSRF": "wrong"})[0], 403)
        self.assertEqual(
            self.request(endpoint, payload, {"Origin": "https://evil.example"})[0], 403
        )
        status, _, body = self.request(endpoint, payload)
        self.assertEqual(status, 200)
        result = json.loads(body)
        self.assertEqual(result["total_cents"], 0)
        self.assertEqual(result["unfiltered_total_cents"], 1200)
        self.assertEqual(result["filter_revision"], 1)
        refreshed = json.loads(self.request("/api/spending?month=2026-09")[2])
        self.assertEqual(refreshed, result)
        self.assertEqual(self.request(endpoint, payload)[0], 409)
        self.assertEqual(
            json.loads(self.request("/api/spending?year=2026")[2])["total_cents"], 1200
        )
        status, _, body = self.request(
            endpoint, {**payload, "revision": 1, "excluded_bill_ids": []}
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["total_cents"], 1200)

    def test_http_ai_review_filter_and_detail_agree(self):
        with self.db.batch("ai", "fictional-reviewer", "虚构逐笔判断") as batch_id:
            add_item(self.db, self.bill_id, "nature", "虚构用途待本人核对", None, [], batch_id)
        status, _, body = self.request("/api/bills?status=ai_reviewed_pending")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertEqual(data["total"], 1)
        self.assertIs(data["items"][0]["ai_reviewed"], True)
        status, _, body = self.request("/api/bills/" + self.bill_id)
        self.assertEqual(status, 200)
        self.assertIs(json.loads(body)["bill"]["ai_reviewed"], True)
        status, _, body = self.request("/api/bills?status=ai_unreviewed_pending")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["total"], 2)

    def test_http_title_save_and_category_filter(self):
        endpoint = "/api/bills/" + self.bill_id
        status, _, body = self.request(endpoint, {"revision": 1, "description": "虚构新标题"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["bill"]["description"], "虚构新标题")
        self.assertEqual(self.request(endpoint, {"revision": 1, "description": "过期标题"})[0], 409)
        self.assertEqual(self.request(endpoint, {"revision": 2, "description": " "})[0], 400)
        self.assertEqual(self.request(endpoint, self.expense(revision=2))[0], 200)
        status, _, body = self.request("/api/bills?category=unclassified")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["total"], 2)
        self.assertNotEqual(json.loads(body)["items"][0]["id"], self.bill_id)
        status, _, body = self.request("/api/bills?category=categorized&status=confirmed")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["items"][0]["description"], "虚构新标题")
        self.assertEqual(self.request("/api/bills?category=unknown")[0], 400)

    def test_http_income_save_succeeds_then_leaves_product_views(self):
        endpoint = "/api/bills/" + self.bill_id
        status, _, body = self.request(
            endpoint, {"revision": 1, "kind": "income", "direction": "inflow"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["bill"]["kind"], "income")
        self.assertEqual(self.request(endpoint)[0], 404)
        status, _, body = self.request("/api/bills")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["total"], 2)
        status, _, body = self.request("/api/history")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["items"])

    def test_history_cards_link_review_items_and_paginate_without_repeating_rows(self):
        with self.db.batch("ai", "test", "逐笔检查") as batch_id:
            add_item(self.db, self.bill_id, "category", "核对虚构分类", None, [], batch_id)
        update_bill(self.db, self.bill_id, self.expense())
        for index in range(101):
            update_bill(
                self.db, self.bill_id, {"revision": index + 2, "notes": f"虚构记录 {index}"}
            )
        status, _, body = self.request("/api/history")
        self.assertEqual(status, 200)
        first = json.loads(body)
        self.assertEqual(len(first["items"]), 100)
        self.assertEqual(first["next_before"], first["items"][-1]["id"])
        status, _, body = self.request(f"/api/history?before={first['next_before']}")
        self.assertEqual(status, 200)
        second = json.loads(body)
        self.assertIsNone(second["next_before"])
        self.assertTrue(all(row["id"] < first["next_before"] for row in second["items"]))
        self.assertTrue(any(row["entity_table"] == "review_items" for row in second["items"]))
        for row in [*first["items"], *second["items"]]:
            self.assertEqual(row["bill_id"], self.bill_id)
            self.assertEqual(row["bill_title"], "虚构商品 <script> 100%")
            self.assertTrue(row["can_open_bill"])
        self.assertEqual(self.request("/api/history?before=0")[0], 400)


if __name__ == "__main__":
    unittest.main()
