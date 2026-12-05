from uuid import uuid4

from accounting.database import Database, now
from accounting.ingest import insert
from accounting.spending import annual_spending_overview, month_dates, spending_overview
from accounting.web import (
    APIError,
    category_spending,
    create_category,
    update_bill,
    update_monthly_spending_filter,
)
from test_web import ReviewFixture


class SpendingTests(ReviewFixture):
    def save_filter(self, identifiers, month="2026-09", revision=0):
        return update_monthly_spending_filter(
            self.db, {"month": month, "revision": revision, "excluded_bill_ids": identifiers}
        )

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

    def test_monthly_filter_recalculates_all_rollups_without_changing_bills_or_annual(self):
        child = create_category(self.db, {"name": "虚构小类", "parent_id": self.category_id})["id"]
        excluded = self.add_bill(amount_cents=180000, personal_base_cents=180000)
        kept = self.add_bill(category_id=child, usage_date="2026-09-02")
        snapshot = {
            table: [tuple(row) for row in self.db.connection.execute(f"SELECT * FROM {table}")]
            for table in ("bills", "raw_records", "bill_sources", "bill_relations")
        }
        result = self.save_filter([excluded])
        self.assertEqual(result["total_cents"], 1200)
        self.assertEqual(result["unfiltered_total_cents"], 181200)
        self.assertEqual([row["id"] for row in result["excluded_records"]], [excluded])
        self.assertEqual([row["id"] for row in result["records"]], [kept])
        self.assertEqual(result["bill_count"], 1)
        self.assertEqual(result["days"][0]["amount_cents"], 0)
        self.assertEqual(result["days"][1]["amount_cents"], 1200)
        self.assertEqual(result["categories"][0]["amount_cents"], 1200)
        self.assertEqual(result["categories"][0]["children"][0]["id"], child)
        self.assertEqual(result["filter_revision"], 1)
        self.assertEqual(
            annual_spending_overview(self.db.connection, "2026")["total_cents"], 181200
        )
        self.assertEqual(
            category_spending(self.db.connection, self.category_id)["total_cents"], 181200
        )
        for table, before in snapshot.items():
            self.assertEqual(
                [tuple(row) for row in self.db.connection.execute(f"SELECT * FROM {table}")], before
            )

    def test_monthly_filter_is_persisted_audited_and_clearable(self):
        identifier = self.add_bill()
        self.save_filter([identifier, identifier])
        readonly = Database(self.path, readonly=True)
        try:
            result = spending_overview(readonly.connection, "2026-09")
            self.assertEqual(result["total_cents"], 0)
            self.assertEqual(len(result["excluded_records"]), 1)
        finally:
            readonly.close()
        cleared = self.save_filter([], revision=1)
        self.assertEqual(cleared["total_cents"], 1200)
        self.assertEqual(cleared["filter_revision"], 2)
        self.assertFalse(cleared["excluded_records"])
        history = self.db.connection.execute(
            "SELECT operation,before_json,after_json FROM updates "
            "WHERE entity_table='monthly_spending_filters' ORDER BY id"
        ).fetchall()
        self.assertEqual([row["operation"] for row in history], ["insert", "update"])
        self.assertIn(identifier, history[1]["before_json"])
        self.assertIn('"excluded_bill_ids_json":"[]"', history[1]["after_json"])

    def test_monthly_filter_uses_usage_month_and_never_excludes_similar_bills(self):
        first = self.add_bill(usage_date="2026-08-02")
        second = self.add_bill(usage_date="2026-08-02")
        september = self.add_bill()
        self.save_filter([first], month="2026-08")
        august = spending_overview(self.db.connection, "2026-08")
        self.assertEqual([row["id"] for row in august["records"]], [second])
        result = spending_overview(self.db.connection, "2026-09")
        self.assertEqual([row["id"] for row in result["records"]], [september])
        self.assertFalse(result["excluded_records"])
        self.assertEqual(result["filter_revision"], 0)

    def test_monthly_filter_stale_version_or_ineligible_selection_is_atomic(self):
        identifier = self.add_bill()
        wrong_month = self.add_bill(usage_date="2026-08-01")
        self.save_filter([identifier])
        before = list(self.db.connection.iterdump())
        for revision, identifiers in (
            (0, []),
            (1, [wrong_month]),
            (1, [self.bill_id]),
            (1, ["missing"]),
        ):
            with self.subTest(identifiers=identifiers), self.assertRaises(APIError) as raised:
                self.save_filter(identifiers, revision=revision)
            self.assertEqual(raised.exception.status, 409)
            self.assertEqual(list(self.db.connection.iterdump()), before)

    def test_monthly_filter_uses_net_refund_amount_and_stale_ids_are_inert(self):
        identifier = self.add_bill()
        refund = self.add_bill(
            kind="refund",
            direction="inflow",
            category_id=None,
            personal_base_cents=None,
            amount_cents=500,
        )
        self.relate(identifier, refund, 500, 500)
        result = self.save_filter([identifier])
        self.assertEqual(result["unfiltered_total_cents"], 700)
        self.assertEqual(result["excluded_records"][0]["personal_net_cents"], 700)
        update_bill(self.db, identifier, {"revision": 1, "usage_date": "2026-08-01"})
        before = list(self.db.connection.iterdump())
        september = spending_overview(self.db.connection, "2026-09")
        self.assertFalse(september["excluded_records"])
        self.assertEqual(september["filter_revision"], 1)
        self.assertEqual(spending_overview(self.db.connection, "2026-08")["total_cents"], 700)
        self.assertEqual(list(self.db.connection.iterdump()), before)

    def test_monthly_filter_rejects_malformed_payloads_without_writes(self):
        payload = {"month": "2026-09", "revision": 0, "excluded_bill_ids": []}
        before = list(self.db.connection.iterdump())
        for extra in (
            {"unknown": True},
            {"month": "2026-13"},
            {"revision": True},
            {"revision": -1},
            {"excluded_bill_ids": "abc"},
            {"excluded_bill_ids": [None]},
            {"excluded_bill_ids": [""]},
            {"excluded_bill_ids": ["x"] * 301},
        ):
            with self.subTest(extra=extra), self.assertRaises((APIError, ValueError)):
                update_monthly_spending_filter(self.db, {**payload, **extra})
            self.assertEqual(list(self.db.connection.iterdump()), before)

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
        annual = annual_spending_overview(self.db.connection, "2026")
        self.assertEqual([record["id"] for record in annual["records"]], [accepted])
        self.assertEqual(annual["unconfirmed_count"], 5)
        self.assertEqual(annual["unallocated_refund_count"], 1)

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
        self.assertEqual(annual_spending_overview(self.db.connection, "2026")["total_cents"], 27800)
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
        self.assertEqual(annual_spending_overview(self.db.connection, "2026")["bill_count"], 0)

    def test_annual_total_equals_twelve_months_and_categories_without_page_limits(self):
        for number in range(1, 13):
            for index in range(6):
                self.add_bill(
                    usage_date=f"2026-{number:02d}-01",
                    amount_cents=1000 + index,
                    personal_base_cents=1000 + index,
                )
        result = annual_spending_overview(self.db.connection, "2026")
        monthly = [
            spending_overview(self.db.connection, f"2026-{number:02d}") for number in range(1, 13)
        ]
        self.assertEqual(result["bill_count"], 72)
        self.assertEqual(len(result["records"]), 72)
        self.assertEqual(result["total_cents"], sum(month["total_cents"] for month in monthly))
        self.assertEqual(
            result["total_cents"], sum(month["amount_cents"] for month in result["months"])
        )
        self.assertEqual(
            result["total_cents"], sum(c["amount_cents"] for c in result["categories"])
        )
        self.assertEqual(
            [m["amount_cents"] for m in result["months"]], [m["total_cents"] for m in monthly]
        )

    def test_annual_usage_dates_and_timezone_boundaries_move_spending_between_years(self):
        moved_in = self.add_bill(paid_at="2025-12-01T04:00:00Z", usage_date="2026-01-01")
        moved_out = self.add_bill(usage_date="2027-01-01")
        local_new_year = self.add_bill(paid_at="2026-12-31T16:01:00Z")
        result = annual_spending_overview(self.db.connection, "2026")
        self.assertEqual([r["id"] for r in result["records"]], [moved_in])
        self.assertEqual(result["months"][0]["amount_cents"], 1200)
        next_year = annual_spending_overview(self.db.connection, "2027")
        self.assertEqual({r["id"] for r in next_year["records"]}, {moved_out, local_new_year})
        self.assertEqual(next_year["total_cents"], 2400)
        self.assertEqual(result["available_years"], ["2027", "2026"])

    def test_cross_year_refund_reduces_original_usage_year(self):
        origin = self.add_bill()
        refund = self.add_bill(
            kind="refund",
            direction="inflow",
            category_id=None,
            personal_base_cents=None,
            paid_at="2027-01-01T04:00:00Z",
            amount_cents=500,
        )
        self.relate(origin, refund, 500, 500)
        self.assertEqual(annual_spending_overview(self.db.connection, "2026")["total_cents"], 700)
        self.assertEqual(annual_spending_overview(self.db.connection, "2027")["total_cents"], 0)

    def test_empty_annual_overview_contains_twelve_months_and_selectable_year(self):
        result = annual_spending_overview(self.db.connection, "2028")
        self.assertEqual(result["total_cents"], 0)
        self.assertEqual(result["bill_count"], 0)
        self.assertEqual(len(result["months"]), 12)
        self.assertEqual(
            result["months"][-1], {"month": "2028-12", "amount_cents": 0, "bill_count": 0}
        )
        self.assertIn("2028", result["available_years"])
        self.assertFalse(result["categories"])

    def test_invalid_years_are_rejected(self):
        for year in ("2026-09", "26", "20260", "", "0000", "0999", 2026):
            with self.subTest(year=year), self.assertRaises(ValueError):
                annual_spending_overview(self.db.connection, year)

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
            self.assertEqual(annual_spending_overview(readonly.connection, "2026")["bill_count"], 1)
        finally:
            readonly.close()
        self.assertEqual(list(self.db.connection.iterdump()), before)
