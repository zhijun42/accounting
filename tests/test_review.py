from dataclasses import replace
from pathlib import Path
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from accounting.database import Database
from accounting.importers import Record, Statement, finalize
from accounting.ingest import import_statements
from accounting.operations import merge_bills, update_bill_fields
from accounting.review import add_item, apply_review, read_bill, snapshot
from accounting.web import bill_detail, create_category, list_bills, update_bill


class AIReviewTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "fictional.sqlite3"
        self.db = Database(self.path)
        self.base = Record(
            "alipay",
            "fictional",
            {"headers": ["收/付款方式"], "values": ["余额"]},
            {"line_start": 2},
            "fictional-pay",
            "fictional-merchant-order",
            "2026-09-20T04:00:30Z",
            "second",
            7300,
            "outflow",
            "餐饮美食",
            "虚构美团付款 100%",
            "虚构商户",
            "交易成功",
            "payment",
        )
        self.payment = self.add(self.base)
        self.order = self.add(
            replace(
                self.base,
                provider="meituan",
                transaction_id="fictional-order",
                occurred_at="2026-09-19T04:00:00Z",
                precision="day",
                category=None,
                description="虚构攀岩馆",
                status=None,
                amount_cents=6800,
                payload={"headers": ["支付方式"], "values": ["微信支付"]},
            )
        )
        self.category = self.db.connection.execute(
            "SELECT id FROM categories WHERE name='运动户外'"
        ).fetchone()[0]
        self.refresh()

    def tearDown(self):
        self.db.close()
        self.directory.cleanup()

    def add(self, record):
        import_statements(
            self.db,
            [
                finalize(
                    Statement(
                        Path("fictional.csv"), "fictional-hash", record.provider, [record], {}
                    )
                )
            ],
        )
        return self.db.connection.execute(
            """
            SELECT s.bill_id FROM bill_sources s JOIN raw_records r ON r.id=s.raw_record_id
            JOIN accounts a ON a.id=r.account_id WHERE r.transaction_id=? AND a.provider=? LIMIT 1
        """,
            (record.transaction_id, record.provider),
        ).fetchone()[0]

    def refresh(self):
        self.sample = snapshot(self.db.connection, "2026-04-01", "2026-09-30", 1000)
        self.items = {item["bill"]["id"]: item for item in self.sample["items"]}

    def decision(self, identifier, **operations):
        return {
            "bill_id": identifier,
            "reason": "虚构的逐笔阅读结论与来源说明",
            "evidence": [{"raw_record_id": s["id"]} for s in self.items[identifier]["sources"]],
            **operations,
        }

    def merge(self, identifier, target=None, role="order"):
        return self.decision(
            identifier,
            merge_into=target or self.payment,
            source_roles={s["id"]: role for s in self.items[identifier]["sources"]},
        )

    def state(self):
        return {
            table: [
                tuple(r) for r in self.db.connection.execute(f"SELECT * FROM {table} ORDER BY id")
            ]
            for table in (*Database.audited_tables, "raw_records", "change_batches", "updates")
        }

    def test_explicit_multi_order_merge_keeps_real_payment_and_all_evidence(self):
        coupon = self.add(
            replace(
                self.base,
                provider="meituan",
                transaction_id="fictional-coupon",
                description="虚构券包",
                amount_cents=480,
                status=None,
                payload={"coupon": "fictional"},
            )
        )
        self.refresh()
        before = self.state()
        plan = [
            self.decision(
                self.payment,
                changes={
                    "kind": "expense",
                    "category_id": self.category,
                    "description": "虚构攀岩活动",
                },
                review={"topic": "category", "status": "resolved"},
            ),
            self.merge(self.order),
            self.merge(coupon),
        ]
        report = apply_review(self.db, self.sample, plan)
        self.assertEqual((report["updated"], report["merged"], report["reviewed"]), (1, 2, 1))
        detail = read_bill(self.db.connection, self.payment)
        self.assertEqual(
            (detail["bill"]["amount_cents"], detail["bill"]["description"]), (7300, "虚构攀岩活动")
        )
        self.assertEqual(detail["bill"]["review_status"], "pending")
        self.assertIsNone(detail["bill"]["usage_date"])
        self.assertIsNone(detail["bill"]["personal_base_cents"])
        self.assertEqual(len(detail["sources"]), 3)
        self.assertEqual(sum(s["is_primary"] for s in detail["sources"]), 1)
        self.assertEqual(before["raw_records"], self.state()["raw_records"])
        self.assertEqual(
            {r[0] for r in before["bill_sources"]}, {r[0] for r in self.state()["bill_sources"]}
        )
        self.assertEqual(
            self.db.connection.execute(
                "SELECT COUNT(*) FROM bills WHERE deleted_at IS NULL"
            ).fetchone()[0],
            1,
        )
        self.assertFalse(
            self.db.connection.execute(
                "SELECT 1 FROM review_items WHERE topic='personal_share'"
            ).fetchone()
        )
        audits = self.db.connection.execute(
            "SELECT * FROM updates WHERE batch_id=?", (report["batch_id"],)
        ).fetchall()
        self.assertTrue(
            any(r["entity_table"] == "bill_sources" and r["operation"] == "delete" for r in audits)
        )
        self.assertTrue(all(json.loads(r["evidence_json"])["reason"] for r in audits))
        self.assertEqual(
            list_bills(self.db.connection, {"status": "ai_reviewed_pending"})["total"], 1
        )
        with self.assertRaisesRegex(ValueError, "changed"):
            apply_review(self.db, self.sample, plan)

    def test_candidates_never_override_an_explicit_merge(self):
        rival = self.add(
            replace(self.base, transaction_id="fictional-rival", payload={"rival": "fictional"})
        )
        self.refresh()
        apply_review(self.db, self.sample, [self.merge(self.order)])
        self.assertIsNone(read_bill(self.db.connection, rival)["bill"]["deleted_at"])
        self.assertFalse(bill_detail(self.db.connection, rival)["bill"]["ai_reviewed"])

    def test_same_provider_and_different_currency_are_evidence_not_executor_guesses(self):
        other = self.add(
            replace(
                self.base,
                transaction_id="fictional-other",
                currency="USD",
                amount_cents=100,
                payload={"currency": "USD"},
            )
        )
        self.refresh()
        apply_review(self.db, self.sample, [self.merge(other, role="funding")])
        bill = read_bill(self.db.connection, self.payment)
        self.assertEqual((bill["bill"]["currency"], bill["bill"]["amount_cents"]), ("CNY", 7300))
        self.assertEqual({s["currency"] for s in bill["sources"]}, {"CNY", "USD"})

    def test_already_linked_snapshot_groups_move_atomically(self):
        original = replace(
            self.base,
            provider="meituan",
            transaction_id="fictional-order",
            description="虚构更新的订单快照",
            payload={"snapshot": "fictional-new"},
        )
        self.add(original)
        self.refresh()
        self.assertEqual(len(self.items[self.order]["sources"]), 2)
        apply_review(self.db, self.sample, [self.merge(self.order)])
        self.assertEqual(len(read_bill(self.db.connection, self.payment)["sources"]), 3)
        self.assertEqual(
            self.db.connection.execute(
                "SELECT COUNT(*) FROM bills WHERE deleted_at IS NULL"
            ).fetchone()[0],
            1,
        )
        self.add(original)
        self.assertEqual(len(read_bill(self.db.connection, self.payment)["sources"]), 3)
        self.assertIsNotNone(read_bill(self.db.connection, self.order)["bill"]["deleted_at"])

    def test_unmentioned_coupon_is_not_merged_or_marked_checked(self):
        coupon = self.add(
            replace(
                self.base,
                provider="meituan",
                transaction_id="fictional-unread-coupon",
                payload={"coupon": "unread"},
            )
        )
        self.refresh()
        apply_review(self.db, self.sample, [self.merge(self.order)])
        self.assertIsNone(read_bill(self.db.connection, coupon)["bill"]["deleted_at"])
        self.assertFalse(bill_detail(self.db.connection, coupon)["bill"]["ai_reviewed"])

    def test_partial_title_update_does_not_infer_any_other_fields_or_a_review(self):
        old = self.items[self.payment]["bill"]
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, changes={"description": "虚构活动新标题"})],
        )
        bill = read_bill(self.db.connection, self.payment)["bill"]
        self.assertEqual(bill["description"], "虚构活动新标题")
        for field in set(old) - {"description", "revision", "updated_at"}:
            self.assertEqual(bill[field], old[field])
        self.assertFalse(bill_detail(self.db.connection, self.payment)["bill"]["ai_reviewed"])

    def test_text_limits_count_characters_not_utf8_bytes(self):
        title, notes = "虚" * 500, "构" * 2000
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, changes={"description": title, "notes": notes})],
        )
        bill = read_bill(self.db.connection, self.payment)["bill"]
        self.assertEqual((bill["description"], bill["notes"]), (title, notes))
        self.refresh()
        before = self.state()
        for field, value in (("description", title + "字"), ("notes", notes + "字")):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "Invalid " + field):
                apply_review(
                    self.db, self.sample, [self.decision(self.payment, changes={field: value})]
                )
            self.assertEqual(self.state(), before)

    def test_merge_before_target_update_keeps_revisions_and_audit_reasons_correct(self):
        merge = {**self.merge(self.order), "reason": "虚构订单关联理由"}
        edit = {
            **self.decision(
                self.payment,
                changes={"description": "虚构归并后的新标题"},
                review={"topic": "category", "status": "resolved"},
            ),
            "reason": "虚构标题修改理由",
        }
        report = apply_review(self.db, self.sample, [merge, edit])
        bill = read_bill(self.db.connection, self.payment)["bill"]
        self.assertEqual((bill["description"], bill["revision"]), ("虚构归并后的新标题", 3))
        self.assertEqual((report["merged"], report["updated"], report["reviewed"]), (1, 1, 1))
        for audit in self.db.connection.execute(
            "SELECT * FROM updates WHERE batch_id=?", (report["batch_id"],)
        ):
            expected = (
                edit
                if audit["entity_id"] == self.payment or audit["entity_table"] == "review_items"
                else merge
            )
            self.assertEqual(audit["reason"], expected["reason"])
            self.assertEqual(json.loads(audit["evidence_json"])["bill_id"], expected["bill_id"])

    def test_category_id_can_select_a_child(self):
        child = create_category(self.db, {"name": "虚构攀岩小类", "parent_id": self.category})["id"]
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, changes={"kind": "expense", "category_id": child})],
        )
        self.assertEqual(read_bill(self.db.connection, self.payment)["bill"]["category_id"], child)

    def test_direction_must_be_authored_not_normalized(self):
        before = self.state()
        with self.assertRaises(sqlite3.IntegrityError):
            apply_review(
                self.db, self.sample, [self.decision(self.payment, changes={"kind": "income"})]
            )
        self.assertEqual(self.state(), before)
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, changes={"kind": "income", "direction": "inflow"})],
        )
        self.assertEqual(read_bill(self.db.connection, self.payment)["bill"]["direction"], "inflow")
        self.assertEqual(self.items[self.payment]["sources"][0]["direction"], "outflow")
        self.assertEqual(list_bills(self.db.connection, {})["total"], 1)

    def test_payment_status_is_explicit_and_not_limited_to_source_keywords(self):
        self.assertEqual(self.items[self.order]["bill"]["payment_status"], "pending")
        apply_review(
            self.db, self.sample, [self.decision(self.order, changes={"payment_status": "settled"})]
        )
        self.assertEqual(
            read_bill(self.db.connection, self.order)["bill"]["payment_status"], "settled"
        )
        self.refresh()
        apply_review(
            self.db, self.sample, [self.decision(self.order, changes={"payment_status": "voided"})]
        )
        self.assertEqual(
            read_bill(self.db.connection, self.order)["bill"]["payment_status"], "voided"
        )

    def test_retained_and_uncertain_reviews_are_explicit_without_bill_changes(self):
        bills = self.state()["bills"]
        apply_review(
            self.db,
            self.sample,
            [
                self.decision(self.payment, review={"topic": "category", "status": "resolved"}),
                self.decision(self.order, review={"topic": "nature", "status": "open"}),
            ],
        )
        self.assertEqual(self.state()["bills"], bills)
        self.assertEqual(
            list_bills(self.db.connection, {"status": "ai_reviewed_pending"})["total"], 2
        )
        self.assertEqual(list_bills(self.db.connection, {"status": "confirmed"})["total"], 0)
        self.assertFalse(
            self.db.connection.execute(
                "SELECT 1 FROM review_items WHERE topic='personal_share'"
            ).fetchone()
        )

    def test_only_explicitly_selected_questions_are_closed(self):
        with self.db.batch("ai", "fictional-agent", "虚构旧问题") as batch:
            add_item(self.db, self.payment, "matching", "虚构来源疑问", None, [], batch)
        self.refresh()
        question = next(
            q for q in self.items[self.payment]["review_items"] if q["topic"] == "matching"
        )
        plan = self.decision(
            self.payment,
            review={"topic": "category", "status": "resolved"},
            resolve_items=[
                {"id": question["id"], "revision": question["revision"], "status": "dismissed"}
            ],
        )
        apply_review(self.db, self.sample, [plan])
        questions = read_bill(self.db.connection, self.payment)["review_items"]
        self.assertEqual(
            next(q["status"] for q in questions if q["id"] == question["id"]), "dismissed"
        )
        self.assertTrue(any(q["topic"] == "nature" and q["status"] == "open" for q in questions))

    def test_questions_are_only_created_when_authored(self):
        plan = self.decision(
            self.payment, questions=[{"topic": "matching", "reason": "虚构需要本人确认的关联问题"}]
        )
        apply_review(self.db, self.sample, [plan])
        self.assertFalse(bill_detail(self.db.connection, self.payment)["bill"]["ai_reviewed"])
        self.assertTrue(
            any(
                q["reason"] == "虚构需要本人确认的关联问题"
                for q in read_bill(self.db.connection, self.payment)["review_items"]
            )
        )

    def test_stale_question_resolution_rolls_back_other_changes(self):
        question = self.items[self.payment]["review_items"][0]
        with self.db.batch("user", "fictional-user", "虚构关闭问题") as batch:
            self.db.connection.execute(
                "UPDATE review_items SET status='resolved',resolved_batch_id=?,revision=revision+1 "
                "WHERE id=?",
                (batch, question["id"]),
            )
        before = self.state()
        plan = self.decision(
            self.payment,
            changes={"description": "不应保存的虚构标题"},
            resolve_items=[
                {"id": question["id"], "revision": question["revision"], "status": "resolved"}
            ],
        )
        with self.assertRaisesRegex(ValueError, "stale"):
            apply_review(self.db, self.sample, [plan])
        self.assertEqual(self.state(), before)

    def test_unrelated_inserts_and_edits_do_not_invalidate_read_evidence(self):
        other = self.add(
            replace(self.base, transaction_id="fictional-unrelated", payload={"other": "fictional"})
        )
        update_bill(self.db, other, {"revision": 1, "description": "虚构无关修改"})
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, review={"topic": "category", "status": "resolved"})],
        )

    def test_referenced_bill_changes_invalidate_the_entire_batch(self):
        update_bill(self.db, self.order, {"revision": 1, "description": "本人修改的虚构标题"})
        before = self.state()
        with self.assertRaisesRegex(ValueError, "changed"):
            apply_review(
                self.db,
                self.sample,
                [
                    self.decision(self.payment, changes={"description": "虚构不能部分写入"}),
                    self.merge(self.order),
                ],
            )
        self.assertEqual(self.state(), before)

    def test_new_source_snapshot_invalidates_referenced_evidence(self):
        self.add(replace(self.base, payload={"snapshot": "fictional-new"}))
        before = self.state()
        with self.assertRaisesRegex(ValueError, "changed"):
            apply_review(
                self.db,
                self.sample,
                [self.decision(self.payment, review={"topic": "nature", "status": "resolved"})],
            )
        self.assertEqual(self.state(), before)

    def test_pending_manual_category_and_title_are_protected(self):
        for fields, conflicting in (
            ({"kind": "expense", "category_id": self.category}, {"category_id": None}),
            ({"description": "本人命名的虚构活动"}, {"description": "AI不能覆盖的虚构标题"}),
        ):
            update_bill(
                self.db,
                self.payment,
                {
                    "revision": read_bill(self.db.connection, self.payment)["bill"]["revision"],
                    **fields,
                },
            )
            self.refresh()
            before = self.state()
            with self.assertRaisesRegex(ValueError, "personal edits"):
                apply_review(
                    self.db, self.sample, [self.decision(self.payment, changes=conflicting)]
                )
            self.assertEqual(self.state(), before)

    def test_personally_confirmed_bill_can_be_reviewed_but_not_changed(self):
        update_bill(
            self.db,
            self.payment,
            {
                "revision": 1,
                "kind": "expense",
                "category_id": self.category,
                "personal_base_cents": 7300,
                "confirm": True,
            },
        )
        self.refresh()
        with self.assertRaisesRegex(ValueError, "personally confirmed"):
            apply_review(
                self.db,
                self.sample,
                [self.decision(self.payment, changes={"notes": "虚构不可覆盖"})],
            )
        apply_review(
            self.db,
            self.sample,
            [self.decision(self.payment, review={"topic": "category", "status": "resolved"})],
        )
        self.assertEqual(
            read_bill(self.db.connection, self.payment)["bill"]["review_status"], "user_confirmed"
        )

    def test_merging_does_not_discard_manual_details(self):
        update_bill(self.db, self.order, {"revision": 1, "notes": "本人给虚构订单的备注"})
        self.refresh()
        before = self.state()
        with self.assertRaisesRegex(ValueError, "personal edits"):
            apply_review(self.db, self.sample, [self.merge(self.order)])
        self.assertEqual(self.state(), before)

    def test_invalid_category_rolls_back_all_prior_mutations(self):
        before = self.state()
        with self.assertRaises(sqlite3.IntegrityError):
            apply_review(
                self.db,
                self.sample,
                [
                    self.decision(self.payment, changes={"description": "虚构先写入的标题"}),
                    self.decision(
                        self.order, changes={"kind": "expense", "category_id": "fictional-missing"}
                    ),
                ],
            )
        self.assertEqual(self.state(), before)

    def test_invalid_review_is_rejected_before_opening_a_batch(self):
        before = self.state()
        with patch.object(self.db, "batch", wraps=self.db.batch) as batch:
            with self.assertRaisesRegex(ValueError, "review"):
                apply_review(
                    self.db,
                    self.sample,
                    [
                        {
                            **self.merge(self.order),
                            "review": {"topic": "fictional-invalid", "status": "resolved"},
                        }
                    ],
                )
            batch.assert_not_called()
        self.assertEqual(self.state(), before)

    def test_invalid_questions_are_rejected_before_opening_a_batch(self):
        before = self.state()
        malformed = (
            None,
            {},
            "fictional-question",
            [None],
            [{"topic": "matching", "reason": " "}],
            [{"topic": "fictional-invalid", "reason": "虚构无效主题"}],
        )
        for questions in malformed:
            with (
                self.subTest(questions=questions),
                patch.object(self.db, "batch", wraps=self.db.batch) as batch,
            ):
                with self.assertRaises(ValueError):
                    apply_review(
                        self.db,
                        self.sample,
                        [
                            self.decision(self.payment, changes={"description": "虚构不能先修改"}),
                            {**self.merge(self.order), "questions": questions},
                        ],
                    )
                batch.assert_not_called()
            self.assertEqual(self.state(), before)

    def test_invalid_resolutions_are_rejected_before_opening_a_batch(self):
        before = self.state()
        question = self.items[self.payment]["review_items"][0]
        valid = {"id": question["id"], "revision": question["revision"], "status": "resolved"}
        malformed = (
            None,
            {},
            [None],
            [{**valid, "id": 1}],
            [{**valid, "id": "fictional-missing"}],
            [{**valid, "revision": 999}],
            [{**valid, "status": "open"}],
            [valid, valid],
        )
        for resolutions in malformed:
            with (
                self.subTest(resolutions=resolutions),
                patch.object(self.db, "batch", wraps=self.db.batch) as batch,
            ):
                with self.assertRaises(ValueError):
                    apply_review(
                        self.db,
                        self.sample,
                        [
                            self.decision(
                                self.payment,
                                changes={"description": "虚构不能先修改"},
                                resolve_items=resolutions,
                            )
                        ],
                    )
                batch.assert_not_called()
            self.assertEqual(self.state(), before)

    def test_source_roles_must_cover_every_moved_source(self):
        before = self.state()
        with self.assertRaisesRegex(ValueError, "roles"):
            apply_review(self.db, self.sample, [{**self.merge(self.order), "source_roles": {}}])
        self.assertEqual(self.state(), before)

    def test_confidence_and_legacy_plans_are_rejected_without_writes(self):
        before = self.state()
        decision = self.decision(self.payment, review={"topic": "category", "status": "resolved"})
        for plan in ([{**decision, "confidence": "high"}], [{"index": 1, "category": "运动户外"}]):
            with self.assertRaisesRegex(ValueError, "Unsupported"):
                apply_review(self.db, self.sample, plan)
        with self.assertRaisesRegex(ValueError, "version 2"):
            apply_review(self.db, {**self.sample, "version": 1}, [decision])
        self.assertEqual(self.state(), before)

    def test_user_only_fields_and_amounts_are_not_ai_editable(self):
        before = self.state()
        for field in (
            "usage_date",
            "personal_base_cents",
            "amount_cents",
            "review_status",
            "classification_locked",
        ):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "Unsupported"):
                apply_review(
                    self.db, self.sample, [self.decision(self.payment, changes={field: 1})]
                )
        self.assertEqual(self.state(), before)

    def test_missing_evidence_unknown_ids_duplicate_decisions_and_cycles_fail_safely(self):
        before = self.state()
        valid = self.decision(self.payment, review={"topic": "nature", "status": "resolved"})
        plans = (
            [{**valid, "evidence": []}],
            [{**valid, "evidence": [{"raw_record_id": "fictional-missing"}]}],
            [{**valid, "bill_id": "fictional-missing"}],
            [valid, valid],
            [self.merge(self.payment)],
            [self.merge(self.order), self.merge(self.payment, self.order)],
        )
        for plan in plans:
            with self.subTest(plan=plan), self.assertRaises(ValueError):
                apply_review(self.db, self.sample, plan)
        self.assertEqual(self.state(), before)

    def test_operations_require_an_audit_context_and_fresh_revisions(self):
        with self.assertRaisesRegex(RuntimeError, "audit"):
            update_bill_fields(self.db, self.payment, 1, {"description": "虚构标题"})
        with self.assertRaisesRegex(ValueError, "stale"):
            with self.db.batch("ai", "fictional-agent", "虚构过期请求"):
                merge_bills(self.db, self.order, self.payment, 999, 1, {})

    def test_snapshot_is_read_only_and_contains_evidence_policy_history_and_categories(self):
        policy = {
            "version": 1,
            "classification_preferences": [
                {"category_name": "虚构交流", "guidance": "虚构社交偏好"}
            ],
        }
        (self.path.parent / "review-policy.json").write_text(json.dumps(policy))
        readonly = Database(self.path, readonly=True)
        try:
            data = snapshot(readonly.connection, "2026-04-01", "2026-09-30")
            self.assertEqual(readonly.connection.total_changes, 0)
        finally:
            readonly.close()
        self.assertEqual(data["review_policy"], policy)
        self.assertNotIn("meituan_matches", data)
        self.assertTrue(data["categories"])
        item = data["items"][0]
        self.assertTrue(item["history"])
        self.assertIn("amount_cents", item["sources"][0])
        self.assertIn("occurred_at", item["sources"][0])
        self.assertIn("raw_payload_json", item["sources"][0])
        self.assertIn("source_locator_json", item["sources"][0])

    def test_pagination_and_more_than_200_rows_are_supported(self):
        records = [
            replace(self.base, transaction_id=f"fictional-page-{i}", payload={"page": i})
            for i in range(205)
        ]
        import_statements(
            self.db,
            [
                finalize(
                    Statement(Path("fictional-pages.csv"), "fictional-pages", "alipay", records)
                )
            ],
        )
        all_rows = snapshot(self.db.connection, "2026-04-01", "2026-09-30", 300)
        first = snapshot(self.db.connection, "2026-04-01", "2026-09-30", 200)
        second = snapshot(self.db.connection, "2026-04-01", "2026-09-30", 200, offset=200)
        self.assertEqual(
            (all_rows["total"], len(all_rows["items"]), len(first["items"]), len(second["items"])),
            (207, 207, 200, 7),
        )
        self.assertEqual(
            {i["bill"]["id"] for i in first["items"]} | {i["bill"]["id"] for i in second["items"]},
            {i["bill"]["id"] for i in all_rows["items"]},
        )
        plan = [
            {
                "bill_id": item["bill"]["id"],
                "reason": "虚构批次逐条结论",
                "evidence": [{"raw_record_id": item["sources"][0]["id"]}],
                "review": {"topic": "nature", "status": "open"},
            }
            for item in all_rows["items"]
        ]
        self.assertEqual(apply_review(self.db, all_rows, plan)["reviewed"], 207)
        explicit = snapshot(
            self.db.connection,
            "2026-04-01",
            "2026-09-30",
            bill_ids=[i["bill"]["id"] for i in all_rows["items"]],
        )
        self.assertEqual(len(explicit["items"]), 207)
        self.assertEqual((explicit["limit"], explicit["offset"]), (207, 0))

    def test_changed_review_policy_rejects_the_batch_without_writes(self):
        (self.path.parent / "review-policy.json").write_text(
            json.dumps({"version": 1, "guidance": "虚构新偏好"})
        )
        before = self.state()
        with self.assertRaisesRegex(ValueError, "policy changed"):
            apply_review(
                self.db,
                self.sample,
                [self.decision(self.payment, changes={"description": "虚构不能使用旧偏好"})],
            )
        self.assertEqual(self.state(), before)

    def test_review_policy_is_preserved_in_each_mutation_audit(self):
        policy = {"version": 1, "guidance": "虚构活动分类偏好"}
        (self.path.parent / "review-policy.json").write_text(json.dumps(policy))
        self.refresh()
        decisions = [
            self.decision(
                self.payment,
                changes={"description": "虚构新标题"},
                review={"topic": "category", "status": "resolved"},
            ),
            self.merge(self.order),
        ]
        report = apply_review(self.db, self.sample, decisions)
        batch = self.db.connection.execute(
            "SELECT * FROM change_batches WHERE id=?", (report["batch_id"],)
        ).fetchone()
        self.assertEqual(
            (batch["actor_type"], batch["actor_label"]), ("ai", "AI Agent · 逐笔账单核对")
        )
        self.assertNotIn("evidence_json", batch.keys())
        audits = self.db.connection.execute(
            "SELECT evidence_json FROM updates WHERE batch_id=?", (report["batch_id"],)
        ).fetchall()
        self.assertTrue(audits)
        for row in audits:
            evidence = json.loads(row["evidence_json"])
            self.assertEqual(evidence["review_policy"], policy)
            self.assertIn(
                {key: value for key, value in evidence.items() if key != "review_policy"}, decisions
            )

    def test_explicit_ids_can_read_evidence_outside_listing_dates_and_archived_bills(self):
        outside = self.add(
            replace(
                self.base,
                transaction_id="fictional-october",
                occurred_at="2026-10-01T04:00:00Z",
                payload={"outside": True},
            )
        )
        data = snapshot(self.db.connection, "2026-04-01", "2026-09-30", bill_ids=[outside])
        self.assertEqual(data["items"][0]["bill"]["id"], outside)
        apply_review(self.db, self.sample, [self.merge(self.order)])
        with self.assertRaisesRegex(ValueError, "deleted"):
            snapshot(self.db.connection, "2026-04-01", "2026-09-30", bill_ids=[self.order])
        archived = snapshot(
            self.db.connection,
            "2026-04-01",
            "2026-09-30",
            bill_ids=[self.order],
            include_deleted=True,
        )
        self.assertEqual(archived["items"][0]["bill"]["merged_into_bill_id"], self.payment)

    def test_query_reads_original_titles_order_ids_and_all_linked_providers(self):
        apply_review(
            self.db,
            self.sample,
            [
                self.decision(self.payment, changes={"description": "虚构新的标题"}),
                self.merge(self.order),
            ],
        )
        for query in ("fictional-merchant-order", "虚构攀岩馆", "100%"):
            data = snapshot(
                self.db.connection, "2026-04-01", "2026-09-30", query=query, provider="meituan"
            )
            self.assertEqual([i["bill"]["id"] for i in data["items"]], [self.payment])
        self.assertEqual(
            snapshot(self.db.connection, "2026-04-01", "2026-09-30", query="_")["total"], 0
        )

    def test_cli_snapshot_apply_backup_and_report_on_fictional_database(self):
        root = Path(__file__).resolve().parents[1]
        sample_path, plan_path, report_path = [
            self.path.parent / name for name in ("sample.json", "plan.json", "report.json")
        ]
        command = [sys.executable, "-m", "accounting.review"]
        result = subprocess.run(
            [
                *command,
                "snapshot",
                "--database",
                str(self.path),
                "--sample",
                str(sample_path),
                "--bill-id",
                self.payment,
            ],
            cwd=root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(sample_path.read_text())
        self.assertEqual(data["version"], 2)
        plan_path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "decisions": [
                        self.decision(
                            self.payment,
                            changes={"description": "虚构CLI标题"},
                            review={"topic": "category", "status": "resolved"},
                        )
                    ],
                }
            )
        )
        result = subprocess.run(
            [
                *command,
                "apply",
                "--database",
                str(self.path),
                "--sample",
                str(sample_path),
                "--plan",
                str(plan_path),
                "--report",
                str(report_path),
            ],
            cwd=root,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(report_path.read_text())
        self.assertEqual((report["updated"], report["reviewed"]), (1, 1))
        self.assertEqual(
            read_bill(self.db.connection, self.payment)["bill"]["description"], "虚构CLI标题"
        )
        backup = Database(report["backup"], readonly=True)
        try:
            self.assertEqual(
                read_bill(backup.connection, self.payment)["bill"]["description"],
                self.base.description,
            )
        finally:
            backup.close()


if __name__ == "__main__":
    unittest.main()
