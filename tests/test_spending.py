from uuid import uuid4

from accounting.database import Database, now
from accounting.ingest import insert
from accounting.spending import month_dates, spending_overview
from accounting.web import create_category, update_bill
from test_web import ReviewFixture


class SpendingTests(ReviewFixture):
    def add_bill(self, **extra):
        identifier = str(uuid4())
        with self.db.batch("user", "fictional-user", "虚构统计测试数据"):
            insert(
                self.db.connection,
                "bills",
                {
                    "id": identifier,
                    "entry_origin": "manual",
                    "kind": "expense",
                    "payment_status": "settled",
                    "direction": "outflow",
                    "amount_cents": 1200,
                    "currency": "CNY",
                    "paid_at": "2026-09-01T04:00:00Z",
                    "time_precision": "second",
                    "description": "虚构消费",
                    "category_id": self.category_id,
                    "personal_base_cents": 1200,
                    "review_status": "user_confirmed",
                    "created_at": now(),
                    "updated_at": now(),
                    **extra,
                },
            )
        return identifier

    def relate(self, origin, related, amount, personal=None, relation_type="refund"):
        with self.db.batch("user", "fictional-user", "虚构金额分配"):
            insert(
                self.db.connection,
                "bill_relations",
                {
                    "id": str(uuid4()),
                    "origin_bill_id": origin,
                    "related_bill_id": related,
                    "relation_type": relation_type,
                    "amount_cents": amount,
                    "personal_refund_cents": personal,
                    "created_at": now(),
                    "updated_at": now(),
                },
            )

    def test_usage_date_moves_payment_to_actual_month_and_recalculates(self):
        update_bill(self.db, self.bill_id, self.expense(usage_date="2026-11-08"))
        june = spending_overview(self.db.connection, "2026-06")
        self.assertEqual(june["total_cents"], 0)
        november = spending_overview(self.db.connection, "2026-11")
        self.assertEqual(november["total_cents"], 1200)
        self.assertEqual(november["days"][7]["amount_cents"], 1200)
        self.assertEqual(november["manual_date_count"], 1)
        update_bill(self.db, self.bill_id, {"revision": 2, "usage_date": "2026-10-31"})
        self.assertEqual(spending_overview(self.db.connection, "2026-11")["total_cents"], 0)
        self.assertEqual(spending_overview(self.db.connection, "2026-10")["total_cents"], 1200)

    def test_blank_usage_date_falls_back_to_local_payment_day(self):
        self.add_bill(paid_at="2026-08-31T16:01:00Z")
        september = spending_overview(self.db.connection, "2026-09")
        self.assertEqual(september["records"][0]["effective_usage_date"], "2026-09-01")
        self.assertEqual(september["payment_date_count"], 1)
        self.assertEqual(spending_overview(self.db.connection, "2026-08")["total_cents"], 0)

    def test_default_month_uses_latest_payment_not_future_usage_date(self):
        self.add_bill(usage_date="2027-02-10")
        self.assertEqual(spending_overview(self.db.connection)["month"], "2026-09")

    def test_total_daily_and_category_rollups_cover_all_records_not_just_one_page(self):
        child = create_category(self.db, {"name": "虚构小类", "parent_id": self.category_id})["id"]
        for index in range(61):
            amount = 1001 + index
            self.add_bill(
                amount_cents=amount,
                personal_base_cents=amount,
                category_id=child if index % 2 else self.category_id,
            )
        result = spending_overview(self.db.connection, "2026-09")
        total = sum(1001 + index for index in range(61))
        self.assertEqual(result["bill_count"], 61)
        self.assertEqual(len(result["records"]), 61)
        self.assertEqual(result["total_cents"], total)
        self.assertEqual(sum(day["amount_cents"] for day in result["days"]), total)
        self.assertEqual(sum(group["amount_cents"] for group in result["categories"]), total)
        self.assertEqual(sum(c["amount_cents"] for c in result["categories"][0]["children"]), total)
        self.assertEqual(
            {c["name"] for c in result["categories"][0]["children"]}, {"虚构小类", "未细分小类"}
        )

    def test_excludes_non_consumption_and_invalid_or_unconfirmed_expenses(self):
        accepted = self.add_bill()
        self.add_bill(review_status="pending")
        self.add_bill(
            kind="pending", review_status="pending", category_id=None, personal_base_cents=None
        )
        self.add_bill(deleted_at=now())
        self.add_bill(inclusion_status="excluded", exclusion_reason="虚构排除")
        self.add_bill(payment_status="voided")
        self.add_bill(payment_status="pending")
        self.add_bill(amount_cents=0, personal_base_cents=0, review_status="pending")
        self.add_bill(personal_base_cents=0)
        self.add_bill(currency="USD")
        for kind in ("income", "internal_transfer", "refund", "reimbursement"):
            self.add_bill(kind=kind, category_id=None, personal_base_cents=None, direction="inflow")
        result = spending_overview(self.db.connection, "2026-09")
        self.assertEqual([record["id"] for record in result["records"]], [accepted])
        self.assertEqual(result["unconfirmed_count"], 3)
        self.assertEqual(result["unallocated_refund_count"], 1)

    def test_personal_share_and_cross_month_refund_without_double_subtracting_reimbursement(self):
        expense = self.add_bill(amount_cents=48800, personal_base_cents=32800)
        reimbursement = self.add_bill(
            kind="reimbursement",
            direction="inflow",
            amount_cents=16000,
            personal_base_cents=None,
            category_id=None,
        )
        self.relate(expense, reimbursement, 16000, relation_type="reimbursement")
        refund = self.add_bill(
            kind="refund",
            direction="inflow",
            amount_cents=5000,
            personal_base_cents=None,
            category_id=None,
            paid_at="2026-10-01T04:00:00Z",
        )
        self.relate(expense, refund, 5000, 5000)
        result = spending_overview(self.db.connection, "2026-09")
        self.assertEqual(result["total_cents"], 27800)
        self.assertEqual(result["records"][0]["amount_cents"], 48800)
        self.assertEqual(spending_overview(self.db.connection, "2026-10")["total_cents"], 0)
        self.assertEqual(
            spending_overview(self.db.connection, "2026-10")["unallocated_refund_count"], 0
        )

    def test_full_refunds_are_not_consumption(self):
        expense = self.add_bill()
        refund = self.add_bill(
            kind="refund", direction="inflow", category_id=None, personal_base_cents=None
        )
        self.relate(expense, refund, 1200, 1200)
        result = spending_overview(self.db.connection, "2026-09")
        self.assertEqual(result["bill_count"], 0)
        self.assertEqual(result["total_cents"], 0)
        self.assertFalse(result["categories"])

    def test_partial_refund_allocation_warns_about_unallocated_remainder(self):
        expense = self.add_bill()
        refund = self.add_bill(
            kind="refund", direction="inflow", category_id=None, personal_base_cents=None
        )
        self.relate(expense, refund, 500, 500)
        result = spending_overview(self.db.connection, "2026-09")
        self.assertEqual(result["total_cents"], 700)
        self.assertEqual(result["unallocated_refund_count"], 1)

    def test_calendar_contains_every_day_including_empty_and_leap_days(self):
        leap = spending_overview(self.db.connection, "2024-02")
        self.assertEqual(len(leap["days"]), 29)
        self.assertEqual(
            leap["days"][-1], {"date": "2024-02-29", "amount_cents": 0, "bill_count": 0}
        )
        self.assertEqual(len(spending_overview(self.db.connection, "2026-02")["days"]), 28)

    def test_invalid_months_are_rejected(self):
        for month in ("2026-13", "2026-00", "2026-2", "26-02", "2026-02-01", "", "0000-01", 2026):
            with self.subTest(month=month), self.assertRaises(ValueError):
                month_dates(month)

    def test_statistics_are_readonly_including_audit_and_raw_records(self):
        self.add_bill()
        before = list(self.db.connection.iterdump())
        readonly = Database(self.path, readonly=True)
        try:
            result = spending_overview(readonly.connection, "2026-09")
            self.assertEqual(result["bill_count"], 1)
        finally:
            readonly.close()
        self.assertEqual(list(self.db.connection.iterdump()), before)
