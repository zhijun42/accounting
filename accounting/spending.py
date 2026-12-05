"""Read confirmed personal spending without classifying or changing any bill."""

from calendar import monthrange
from datetime import datetime, timedelta, timezone
import re
import json


def month_dates(month):
    if not isinstance(month, str) or not re.fullmatch(r"[1-9][0-9]{3}-(0[1-9]|1[0-2])", month):
        raise ValueError("Month must be YYYY-MM")
    year, number = map(int, month.split("-"))
    return f"{month}-01", f"{month}-{monthrange(year, number)[1]:02d}"


def spending_records(connection, where, values):
    return [
        dict(row)
        for row in connection.execute(
            f"""
            SELECT d.id, d.description, d.counterparty, d.paid_at, d.amount_cents,
                   d.category_id, d.source_provider, c.name category_name,
                   p.name parent_category_name, COALESCE(p.id, c.id) root_category_id,
                   COALESCE(p.name, c.name) root_category_name,
                   e.effective_usage_date, e.usage_date_source, e.personal_net_cents
            FROM personal_expenses e JOIN bill_details d ON d.id = e.id
            JOIN categories c ON c.id = d.category_id
            LEFT JOIN categories p ON p.id = c.parent_id
            WHERE e.personal_net_cents > 0 AND {where}
            ORDER BY e.effective_usage_date DESC, d.paid_at DESC, d.id DESC
            """,
            values,
        )
    ]


def spending_summary(connection, start, end, records=None):
    if records is None:
        records = spending_records(
            connection, "e.effective_usage_date BETWEEN ? AND ?", (start, end)
        )
    categories = {}
    for record in records:
        amount = record["personal_net_cents"]
        root_id = record["root_category_id"]
        category = categories.setdefault(
            root_id,
            {
                "id": root_id,
                "name": record["root_category_name"],
                "amount_cents": 0,
                "bill_count": 0,
                "children": {},
            },
        )
        category["amount_cents"] += amount
        category["bill_count"] += 1
        child = category["children"].setdefault(
            record["category_id"],
            {
                "id": record["category_id"],
                "name": record["category_name"] if record["parent_category_name"] else "未细分小类",
                "amount_cents": 0,
                "bill_count": 0,
            },
        )
        child["amount_cents"] += amount
        child["bill_count"] += 1
    ranked = sorted(categories.values(), key=lambda c: (-c["amount_cents"], c["name"], c["id"]))
    for category in ranked:
        category["children"] = sorted(
            category["children"].values(), key=lambda c: (-c["amount_cents"], c["name"], c["id"])
        )
    unconfirmed = connection.execute(
        """
        SELECT COUNT(*) FROM bills
        WHERE deleted_at IS NULL AND review_status = 'pending'
          AND kind IN ('pending', 'expense') AND payment_status = 'settled' AND amount_cents > 0
          AND inclusion_status = 'included'
          AND currency = 'CNY'
          AND COALESCE(usage_date, date(paid_at, '+8 hours')) BETWEEN ? AND ?
        """,
        (start, end),
    ).fetchone()[0]
    unallocated_refunds = connection.execute(
        """
        SELECT COUNT(*) FROM bills b
        WHERE b.deleted_at IS NULL AND b.kind = 'refund' AND b.payment_status = 'settled'
          AND b.review_status != 'pending' AND b.inclusion_status = 'included'
          AND b.currency = 'CNY' AND b.amount_cents > 0
          AND date(b.paid_at, '+8 hours') BETWEEN ? AND ?
          AND COALESCE((SELECT SUM(r.amount_cents) FROM bill_relations r
                        WHERE r.related_bill_id = b.id AND r.relation_type = 'refund'), 0)
              < b.amount_cents
        """,
        (start, end),
    ).fetchone()[0]
    return {
        "total_cents": sum(r["personal_net_cents"] for r in records),
        "bill_count": len(records),
        "manual_date_count": sum(r["usage_date_source"] == "manual" for r in records),
        "payment_date_count": sum(r["usage_date_source"] == "payment_default" for r in records),
        "unconfirmed_count": unconfirmed,
        "unallocated_refund_count": unallocated_refunds,
        "categories": ranked,
        "records": records,
    }


def spending_overview(connection, month=None):
    if month is None:
        latest = connection.execute("""
            SELECT MAX(date(b.paid_at, '+8 hours')) FROM personal_expenses e
            JOIN bills b ON b.id = e.id
        """).fetchone()[0]
        month = (latest or datetime.now(timezone(timedelta(hours=8))).date().isoformat())[:7]
    start, end = month_dates(month)
    preference = connection.execute(
        "SELECT * FROM monthly_spending_filters WHERE id=?", (month,)
    ).fetchone()
    excluded_ids = set(json.loads(preference["excluded_bill_ids_json"])) if preference else set()
    all_records = spending_records(
        connection, "e.effective_usage_date BETWEEN ? AND ?", (start, end)
    )
    excluded = [record for record in all_records if record["id"] in excluded_ids]
    visible = [record for record in all_records if record["id"] not in excluded_ids]
    summary = spending_summary(connection, start, end, visible)
    days = {
        f"{month}-{day:02d}": {"date": f"{month}-{day:02d}", "amount_cents": 0, "bill_count": 0}
        for day in range(1, int(end[-2:]) + 1)
    }
    for record in summary["records"]:
        day = days[record["effective_usage_date"]]
        day["amount_cents"] += record["personal_net_cents"]
        day["bill_count"] += 1
    return {
        "month": month,
        **summary,
        "days": list(days.values()),
        "unfiltered_total_cents": sum(record["personal_net_cents"] for record in all_records),
        "excluded_records": excluded,
        "filter_revision": preference["revision"] if preference else 0,
    }


def annual_spending_overview(connection, year):
    if not isinstance(year, str) or not re.fullmatch(r"[1-9][0-9]{3}", year):
        raise ValueError("Year must be YYYY")
    summary = spending_summary(connection, f"{year}-01-01", f"{year}-12-31")
    months = {
        f"{year}-{number:02d}": {
            "month": f"{year}-{number:02d}",
            "amount_cents": 0,
            "bill_count": 0,
        }
        for number in range(1, 13)
    }
    for record in summary["records"]:
        month = months[record["effective_usage_date"][:7]]
        month["amount_cents"] += record["personal_net_cents"]
        month["bill_count"] += 1
    years = connection.execute("""
        SELECT DISTINCT substr(COALESCE(usage_date, date(paid_at, '+8 hours')), 1, 4)
        FROM bills
        WHERE deleted_at IS NULL AND kind IN ('pending', 'expense')
          AND payment_status = 'settled' AND inclusion_status = 'included'
          AND currency = 'CNY' AND amount_cents > 0
    """).fetchall()
    return {
        "year": year,
        "available_years": sorted({year, *(row[0] for row in years)}, reverse=True),
        **summary,
        "months": list(months.values()),
    }
