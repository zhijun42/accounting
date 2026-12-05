from datetime import datetime, timezone
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
import json
import re
import secrets
import sqlite3

from .database import Database, json_text, now
from .ingest import insert
from .operations import update_bill_fields
from .read_cache import ReadCache
from .spending import annual_spending_overview, month_dates, spending_overview, spending_records


KINDS = {
    "pending",
    "expense",
    "income",
    "refund",
    "reimbursement",
    "internal_transfer",
    "debt_repayment",
    "investment",
}
PROVIDERS = {"alipay", "wechat", "meituan", "icbc", "manual"}
BILL_PAGE_SIZE = 50
HISTORY_PAGE_SIZE = 100

# A decision can leave every bill field unchanged, so edits alone do not prove an AI review.
REVIEWED_BILLS = """
    WITH hidden_bills AS (
        SELECT b.id AS bill_id FROM bills b
        WHERE b.kind IN ('income','internal_transfer')
    ), ai_checks AS (
        SELECT DISTINCT json_extract(u.after_json, '$.bill_id') AS bill_id
        FROM updates u JOIN change_batches b ON b.id = u.batch_id
        WHERE b.actor_type = 'ai' AND u.entity_table = 'review_items' AND u.operation = 'insert'
          AND json_extract(u.after_json, '$.topic') IN ('nature', 'category')
          AND json_extract(u.after_json, '$.bill_id') IS NOT NULL
    ), reviewed_bills AS (
        SELECT d.*, d.id IN (SELECT bill_id FROM ai_checks) AS ai_reviewed
        FROM bill_details d
    )
"""


def bill_json(row):
    return {**dict(row), "ai_reviewed": bool(row["ai_reviewed"])}


class APIError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def integer(value, minimum, maximum, label):
    if type(value) is not int or not minimum <= value <= maximum:
        raise APIError(400, f"{label}不合法")
    return value


def text(value, maximum, label, nullable=False):
    if nullable and value is None:
        return None
    if not isinstance(value, str) or len(value) > maximum:
        raise APIError(400, f"{label}不合法")
    return value.strip() or None


def category_rows(connection):
    return [
        dict(row)
        for row in connection.execute("""
        SELECT c.*, p.name parent_name FROM categories c
        LEFT JOIN categories p ON p.id = c.parent_id
        WHERE c.is_active = 1 ORDER BY c.sort_order, c.name
    """)
    ]


def category_usage(connection):
    return dict(
        connection.execute("""
        WITH direct_usage AS (
            SELECT category_id, COUNT(*) AS bill_count
            FROM bills WHERE category_id IS NOT NULL GROUP BY category_id
        ), child_usage AS (
            SELECT c.parent_id, SUM(u.bill_count) AS bill_count
            FROM direct_usage u JOIN categories c ON c.id = u.category_id
            GROUP BY c.parent_id
        )
        SELECT c.id, COALESCE(d.bill_count, 0) + COALESCE(s.bill_count, 0)
        FROM categories c
        LEFT JOIN direct_usage d ON d.category_id = c.id
        LEFT JOIN child_usage s ON s.parent_id = c.id
        WHERE c.is_active = 1
    """)
    )


def filters(parameters):
    start = parameters.get("start", "2026-01-01")
    end = parameters.get("end", "2026-12-31")
    if (
        not start
        or not end
        or not Database.valid_usage_date(start)
        or not Database.valid_usage_date(end)
        or start > end
    ):
        raise APIError(400, "请选择有效的起止日期")
    clauses = [
        "d.deleted_at IS NULL",
        "d.id NOT IN (SELECT bill_id FROM hidden_bills)",
        "date(d.paid_at,'+8 hours') BETWEEN ? AND ?",
    ]
    values = [start, end]
    provider = parameters.get("provider", "all")
    if provider != "all":
        if provider not in PROVIDERS:
            raise APIError(400, "来源平台不合法")
        clauses.append("d.source_provider = ?")
        values.append(provider)
    kind = parameters.get("kind", "all")
    if kind != "all":
        if kind not in KINDS:
            raise APIError(400, "资金性质不合法")
        clauses.append("d.kind = ?")
        values.append(kind)
    category = parameters.get("category", "all")
    if category == "unclassified":
        clauses.append("d.kind IN ('pending','expense') AND d.category_id IS NULL")
    elif category == "categorized":
        clauses.append("d.kind = 'expense' AND d.category_id IS NOT NULL")
    elif category != "all":
        raise APIError(400, "分类筛选不合法")
    query = parameters.get("q", "").strip()
    if len(query) > 200:
        raise APIError(400, "搜索内容过长")
    if query:
        escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        clauses.append(
            "(d.description LIKE ? ESCAPE '\\' OR d.counterparty LIKE ? ESCAPE '\\' "
            "OR d.transaction_id LIKE ? ESCAPE '\\')"
        )
        values.extend(["%" + escaped + "%"] * 3)
    return clauses, values


def list_bills(connection, parameters):
    clauses, values = filters(parameters)
    base = " AND ".join(clauses)
    summary = dict(
        connection.execute(
            REVIEWED_BILLS
            + f"""
        SELECT COUNT(*) total,
            COALESCE(SUM(review_status = 'pending'),0) pending,
            COALESCE(SUM(review_status = 'pending' AND ai_reviewed = 1),0) ai_reviewed_pending,
            COALESCE(SUM(review_status = 'pending' AND ai_reviewed = 0),0) ai_unreviewed_pending,
            COALESCE(SUM(review_status != 'pending'),0) confirmed,
            COALESCE(SUM(category_id IS NOT NULL),0) categorized
        FROM reviewed_bills d WHERE {base}
    """,
            values,
        ).fetchone()
    )
    status = parameters.get("status", "all")
    if status == "pending":
        clauses.append("d.review_status = 'pending'")
    elif status in {"ai_reviewed_pending", "ai_unreviewed_pending"}:
        clauses.append("d.review_status = 'pending'")
        clauses.append("d.ai_reviewed = ?")
        values.append(int(status == "ai_reviewed_pending"))
    elif status == "confirmed":
        clauses.append("d.review_status != 'pending'")
    elif status != "all":
        raise APIError(400, "核对状态不合法")
    try:
        page = integer(int(parameters.get("page", "1")), 1, 100000, "页码")
    except ValueError as error:
        raise APIError(400, "页码不合法") from error
    where = " AND ".join(clauses)
    total = connection.execute(
        REVIEWED_BILLS + f"SELECT COUNT(*) FROM reviewed_bills d WHERE {where}", values
    ).fetchone()[0]
    rows = connection.execute(
        REVIEWED_BILLS
        + f"""
        SELECT d.*, c.name category_name, p.name parent_category_name,
            d.review_status = 'pending' AND d.kind != 'pending'
            AND (d.payment_status = 'settled' OR d.inclusion_status = 'excluded')
            AND (d.kind != 'expense' OR (c.is_active = 1 AND d.direction = 'outflow'
                AND d.amount_cents > 0))
            AND NOT EXISTS(
                SELECT 1 FROM review_items r WHERE r.bill_id = d.id AND r.status = 'open'
                -- An importer's initial nature placeholder is satisfied by a saved kind.
                AND (r.topic != 'nature' OR r.raw_record_id IS NULL)
            ) AS bulk_confirmable
        FROM reviewed_bills d LEFT JOIN categories c ON c.id = d.category_id
        LEFT JOIN categories p ON p.id = c.parent_id
        WHERE {where} ORDER BY d.paid_at DESC, d.id DESC LIMIT ? OFFSET ?
    """,
        [*values, BILL_PAGE_SIZE, (page - 1) * BILL_PAGE_SIZE],
    ).fetchall()
    return {
        "items": [
            {**bill_json(row), "bulk_confirmable": bool(row["bulk_confirmable"])} for row in rows
        ],
        "total": total,
        "page": page,
        "page_size": BILL_PAGE_SIZE,
        "summary": summary,
    }


def history_rows(connection, bill_id=None, *, before=None, limit=HISTORY_PAGE_SIZE):
    where, values = (
        ("u.entity_table = 'bills' AND u.entity_id = ?", [bill_id])
        if bill_id
        else ("b.actor_type != 'importer'", [])
    )
    if bill_id is None:
        where += """ AND NOT (
            (u.entity_table = 'bills' AND u.entity_id IN (SELECT bill_id FROM hidden_bills))
            OR (u.entity_table IN ('review_items','bill_sources') AND
                COALESCE(json_extract(u.after_json, '$.bill_id'),
                    json_extract(u.before_json, '$.bill_id'), '')
                IN (SELECT bill_id FROM hidden_bills))
        )"""
    if before is not None:
        where += " AND u.id < ?"
        values.append(before)
    rows = connection.execute(
        REVIEWED_BILLS
        + f"""
        , recent AS (
            SELECT u.*, b.actor_type, b.actor_label,
                CASE
                    WHEN u.entity_table = 'bills' THEN u.entity_id
                    WHEN u.entity_table IN ('review_items', 'bill_sources') THEN COALESCE(
                        json_extract(u.after_json, '$.bill_id'),
                        json_extract(u.before_json, '$.bill_id'))
                    WHEN u.entity_table = 'bill_relations' THEN COALESCE(
                        json_extract(u.after_json, '$.origin_bill_id'),
                        json_extract(u.before_json, '$.origin_bill_id'))
                END AS bill_id
            FROM updates u JOIN change_batches b ON b.id = u.batch_id
            WHERE {where} ORDER BY u.id DESC LIMIT ?
        )
        SELECT recent.*,
            COALESCE(NULLIF(TRIM(d.description), ''), d.counterparty) AS bill_title,
            d.id IS NOT NULL AND d.deleted_at IS NULL AS can_open_bill
        FROM recent
        LEFT JOIN bills d ON d.id = recent.bill_id AND d.kind NOT IN ('income', 'internal_transfer')
        ORDER BY recent.id DESC
    """,
        [*values, limit],
    ).fetchall()
    result = []
    for row in rows:
        item = dict(row)
        for field in ("before_json", "after_json", "evidence_json"):
            item[field.removesuffix("_json")] = (
                json.loads(item.pop(field)) if item[field] is not None else None
            )
        item["can_open_bill"] = bool(item["can_open_bill"])
        result.append(item)
    return result


def history_page(connection, parameters):
    before = parameters.get("before")
    if before is not None:
        if not before.isascii() or not before.isdecimal() or len(before) > 16:
            raise APIError(400, "修改记录游标不合法")
        before = integer(int(before), 1, 2**53 - 1, "修改记录游标")
    rows = history_rows(connection, before=before, limit=HISTORY_PAGE_SIZE + 1)
    items = rows[:HISTORY_PAGE_SIZE]
    return {
        "items": items,
        "next_before": items[-1]["id"] if len(rows) > HISTORY_PAGE_SIZE else None,
    }


def bill_detail(connection, bill_id, include_hidden=False):
    visibility = "" if include_hidden else " AND id NOT IN (SELECT bill_id FROM hidden_bills)"
    row = connection.execute(
        REVIEWED_BILLS
        + "SELECT * FROM reviewed_bills WHERE id = ? AND deleted_at IS NULL"
        + visibility,
        (bill_id,),
    ).fetchone()
    if row is None:
        raise APIError(404, "找不到这笔记录")
    sources = []
    for source in connection.execute(
        """
        SELECT r.*, a.provider, s.role, s.is_primary FROM bill_sources s
        JOIN raw_records r ON r.id = s.raw_record_id
        JOIN accounts a ON a.id = r.account_id WHERE s.bill_id = ?
        ORDER BY s.is_primary DESC, r.created_at
    """,
        (bill_id,),
    ):
        item = dict(source)
        item["payload"] = json.loads(item.pop("raw_payload_json"))
        item["locator"] = json.loads(item.pop("source_locator_json"))
        sources.append(item)
    return {
        "bill": bill_json(row),
        "sources": sources,
        "history": history_rows(connection, bill_id),
        "review_items": [
            dict(r)
            for r in connection.execute(
                "SELECT * FROM review_items WHERE bill_id = ? AND status = 'open'", (bill_id,)
            )
        ],
    }


def bill_confirmation_fields(values, amount_cents):
    fields = {"review_status": "user_confirmed", "classification_locked": 1}
    if values["kind"] == "expense":
        if not values["category_id"] or values["direction"] != "outflow" or amount_cents <= 0:
            raise APIError(400, "确认消费前请填写分类，并确保是金额大于零的支出")
        if values["personal_base_cents"] is None:
            fields["personal_base_cents"] = amount_cents
    return fields


def resolve_confirmed_bill_items(connection, bill_id, batch_id):
    connection.execute(
        """
        UPDATE review_items SET status = 'resolved', resolved_batch_id = ?, updated_at = ?,
            revision = revision + 1
        WHERE bill_id = ? AND status = 'open'
            AND topic IN ('nature','category','personal_share')
        """,
        (batch_id, now(), bill_id),
    )


def confirm_bill_page(db, parameters, payload):
    submitted = payload.get("items")
    if set(payload) != {"items"} or type(submitted) is not list:
        raise APIError(400, "请提供当前页的账单")
    if not 0 < len(submitted) <= BILL_PAGE_SIZE:
        raise APIError(400, "本页最多包含 50 笔账单")
    for item in submitted:
        if (
            type(item) is not dict
            or set(item) != {"id", "revision", "bulk_confirmable"}
            or type(item["id"]) is not str
            or type(item["revision"]) is not int
            or type(item["bulk_confirmable"]) is not bool
        ):
            raise APIError(400, "当前页的账单或版本不合法")

    with db.batch("user", "local-review-ui", "本人批量确认本页账单") as batch_id:
        page = list_bills(db.connection, parameters)["items"]
        current = [
            {key: row[key] for key in ("id", "revision", "bulk_confirmable")} for row in page
        ]
        if submitted != current:
            raise APIError(409, "本页账单已变化，请刷新后重新核对")
        eligible = [row for row in page if row["bulk_confirmable"]]
        if not eligible:
            raise APIError(400, "本页没有可以批量确认的账单")
        for row in eligible:
            identifier = row["id"]
            db.explain(
                "本人批量确认本页账单",
                [{"bill_id": identifier, "previous_revision": row["revision"]}],
            )
            fields = bill_confirmation_fields(row, row["amount_cents"])
            update_bill_fields(db, identifier, row["revision"], fields)
            resolve_confirmed_bill_items(db.connection, identifier, batch_id)
    pending = sum(row["review_status"] == "pending" for row in page)
    return {"confirmed": len(eligible), "skipped": pending - len(eligible)}


def update_bill(db, bill_id, payload):
    allowed = {
        "revision",
        "kind",
        "direction",
        "payment_status",
        "category_id",
        "personal_base_cents",
        "usage_date",
        "notes",
        "inclusion_status",
        "exclusion_reason",
        "description",
        "confirm",
    }
    if set(payload) - allowed:
        raise APIError(400, "包含不支持的修改字段")
    revision = integer(payload.get("revision"), 1, 2**53 - 1, "记录版本")
    confirm = payload.get("confirm", False)
    if type(confirm) is not bool:
        raise APIError(400, "确认标记不合法")
    with db.batch(
        "user", "local-review-ui", "在本地界面核对账单", [{"bill_id": bill_id}]
    ) as batch_id:
        old = db.connection.execute(
            "SELECT * FROM bills WHERE id = ? AND deleted_at IS NULL", (bill_id,)
        ).fetchone()
        if old is None:
            raise APIError(404, "找不到这笔记录")
        if old["revision"] != revision:
            raise APIError(409, "这笔记录已被修改，请重新加载后核对；本次修改未保存")
        values = {key: payload.get(key, old[key]) for key in allowed - {"revision", "confirm"}}
        if "description" in payload:
            values["description"] = text(payload["description"], 500, "消费标题")
            if not values["description"]:
                raise APIError(400, "请填写消费标题")
        if values["kind"] not in KINDS or values["direction"] not in {"outflow", "inflow", "none"}:
            raise APIError(400, "资金性质或方向不合法")
        if values["payment_status"] not in {"settled", "pending", "voided"} or values[
            "inclusion_status"
        ] not in {"included", "excluded"}:
            raise APIError(400, "支付或统计状态不合法")
        for field, maximum in (
            ("notes", 2000),
            ("exclusion_reason", 500),
            ("category_id", 100),
            ("usage_date", 10),
        ):
            values[field] = text(values[field], maximum, field, nullable=True)
        if not Database.valid_usage_date(values["usage_date"]):
            raise APIError(400, "使用日期不是有效的日历日期")
        if values["kind"] == "expense":
            if values["personal_base_cents"] is not None:
                integer(values["personal_base_cents"], 0, old["amount_cents"], "本人承担金额")
        elif any(
            values[field] is not None
            for field in ("category_id", "personal_base_cents", "usage_date")
        ):
            raise APIError(400, "非消费记录不填写消费分类、本人承担金额或使用日期")
        if values["inclusion_status"] == "included":
            values["exclusion_reason"] = None
        elif not values["exclusion_reason"]:
            raise APIError(400, "排除记录时请填写原因")
        if confirm and values["kind"] == "pending":
            raise APIError(400, "确认前请先选择资金性质")
        review_status = (
            "user_confirmed" if confirm or old["review_status"] != "pending" else "pending"
        )
        if values["kind"] == "pending":
            review_status = "pending"
        if review_status != "pending":
            values.update(bill_confirmation_fields(values, old["amount_cents"]))
        else:
            values.update(review_status="pending", classification_locked=0)
        changed = {key: value for key, value in values.items() if value != old[key]}
        if changed:
            db.explain(
                "本人在界面确认账单" if confirm else "本人在界面修改账单",
                [{"bill_id": bill_id, "previous_revision": revision, "fields": sorted(changed)}],
            )
            update_bill_fields(db, bill_id, revision, changed)
        if confirm:
            resolve_confirmed_bill_items(db.connection, bill_id, batch_id)
    # The editor needs a successful response before refreshing a bill that has just become hidden.
    return bill_detail(db.connection, bill_id, include_hidden=True)


def update_monthly_spending_filter(db, payload):
    if set(payload) != {"month", "revision", "excluded_bill_ids"}:
        raise APIError(400, "月度筛选字段不合法")
    month = text(payload["month"], 7, "月份")
    start, end = month_dates(month)
    revision = integer(payload["revision"], 0, 2**31 - 1, "筛选版本")
    identifiers = payload["excluded_bill_ids"]
    if type(identifiers) is not list or len(identifiers) > 300:
        raise APIError(400, "每月最多排除300笔账单")
    if any(
        not isinstance(identifier, str) or not identifier or len(identifier) > 100
        for identifier in identifiers
    ):
        raise APIError(400, "账单编号不合法")
    identifiers = sorted(set(identifiers))
    with db.batch(
        "user",
        "local-review-ui",
        f"本人调整{month}月度概览排除清单",
        [{"month": month, "excluded_bill_ids": identifiers}],
    ):
        old = db.connection.execute(
            "SELECT * FROM monthly_spending_filters WHERE id=?", (month,)
        ).fetchone()
        if (old["revision"] if old else 0) != revision:
            raise APIError(409, "本月筛选已被修改；请取消后刷新概览再重试，本次修改未保存")
        eligible = {
            record["id"]
            for record in spending_records(
                db.connection, "e.effective_usage_date BETWEEN ? AND ?", (start, end)
            )
        }
        if set(identifiers) - eligible:
            raise APIError(409, "部分账单已不属于本月有效消费；请取消后刷新概览再选择")
        value = json_text(identifiers)
        stamp = now()
        if old is None and identifiers:
            insert(
                db.connection,
                "monthly_spending_filters",
                {
                    "id": month,
                    "excluded_bill_ids_json": value,
                    "created_at": stamp,
                    "updated_at": stamp,
                },
            )
        elif old and old["excluded_bill_ids_json"] != value:
            db.connection.execute(
                "UPDATE monthly_spending_filters SET excluded_bill_ids_json=?,"
                "updated_at=?,revision=revision+1 WHERE id=?",
                (value, stamp, month),
            )
        return spending_overview(db.connection, month)


def create_category(db, payload):
    if set(payload) - {"name", "parent_id"}:
        raise APIError(400, "包含不支持的分类字段")
    name = text(payload.get("name"), 40, "分类名称")
    parent_id = text(payload.get("parent_id"), 100, "上级分类", nullable=True)
    if not name:
        raise APIError(400, "请填写分类名称")
    identifier, timestamp = str(uuid4()), now()
    with db.batch(
        "user", "local-review-ui", "本人添加消费分类", [{"name": name, "parent_id": parent_id}]
    ):
        if (
            parent_id
            and not db.connection.execute(
                "SELECT 1 FROM categories WHERE id = ? AND parent_id IS NULL AND is_active = 1",
                (parent_id,),
            ).fetchone()
        ):
            raise APIError(400, "请选择有效的大类")
        archived = db.connection.execute(
            "SELECT id, revision FROM categories WHERE name = ? COLLATE NOCASE "
            "AND parent_id IS ? AND is_active = 0",
            (name, parent_id),
        ).fetchone()
        if archived:
            identifier = archived["id"]
            db.connection.execute(
                "UPDATE categories SET is_active=1, updated_at=?, revision=revision+1 WHERE id=?",
                (timestamp, identifier),
            )
        else:
            insert(
                db.connection,
                "categories",
                {
                    "id": identifier,
                    "parent_id": parent_id,
                    "name": name,
                    "created_at": timestamp,
                    "updated_at": timestamp,
                },
            )
    return {"id": identifier, "categories": category_rows(db.connection)}


def active_category(connection, identifier):
    row = connection.execute(
        "SELECT c.*, p.name parent_name FROM categories c "
        "LEFT JOIN categories p ON p.id=c.parent_id WHERE c.id=? AND c.is_active=1",
        (identifier,),
    ).fetchone()
    if row is None:
        raise APIError(404, "找不到这个分类，请刷新分类列表")
    return dict(row)


def category_deletion_state(connection, identifier):
    categories = [
        dict(row)
        for row in connection.execute(
            "SELECT * FROM categories WHERE id=? OR parent_id=? ORDER BY id",
            (identifier, identifier),
        )
    ]
    bills = [
        dict(row)
        for row in connection.execute(
            "SELECT b.id, b.revision, b.deleted_at FROM bills b JOIN categories c "
            "ON c.id=b.category_id WHERE c.id=? OR c.parent_id=? ORDER BY b.id",
            (identifier, identifier),
        )
    ]
    # Include bill versions and the whole subtree so a stale preview cannot move unseen records.
    token = sha256(json_text([categories, bills]).encode()).hexdigest()
    return categories, bills, token


def category_detail(connection, identifier):
    category = active_category(connection, identifier)
    categories, bills, token = category_deletion_state(connection, identifier)
    return {
        "category": category,
        "bill_count": len(bills),
        "archived_bill_count": sum(b["deleted_at"] is not None for b in bills),
        "child_count": sum(c["id"] != identifier and c["is_active"] for c in categories),
        "delete_token": token,
    }


def update_category(db, identifier, payload):
    if set(payload) - {"name", "parent_id", "revision"}:
        raise APIError(400, "包含不支持的分类字段")
    name = text(payload.get("name"), 40, "分类名称")
    revision = integer(payload.get("revision"), 1, 2**53 - 1, "分类版本")
    if not name:
        raise APIError(400, "请填写分类名称")
    with db.batch("user", "local-review-ui", "本人编辑消费分类", [{"category_id": identifier}]):
        old = active_category(db.connection, identifier)
        if old["revision"] != revision:
            raise APIError(409, "这个分类已被修改，请刷新分类列表后重试")
        parent = text(payload.get("parent_id", old["parent_id"]), 100, "上级分类", nullable=True)
        if old["parent_id"] is None and parent is not None:
            raise APIError(400, "大类不能改为小类；请直接编辑它的细分分类")
        if old["parent_id"] is not None and parent is None:
            raise APIError(400, "请为小类选择所属大类")
        if parent and active_category(db.connection, parent)["parent_id"] is not None:
            raise APIError(400, "小类只能属于一个有效的大类")
        if old["name"] != name or old["parent_id"] != parent:
            db.connection.execute(
                "UPDATE categories SET name=?, parent_id=?, updated_at=?, revision=revision+1 "
                "WHERE id=?",
                (name, parent, now(), identifier),
            )
    return {"id": identifier, "categories": category_rows(db.connection)}


def delete_category(db, identifier, payload):
    if set(payload) - {"delete_token", "replacement_id"}:
        raise APIError(400, "包含不支持的删除字段")
    token = text(payload.get("delete_token"), 64, "删除预览版本")
    replacement = text(payload.get("replacement_id"), 100, "迁移分类", nullable=True)
    with db.batch(
        "user",
        "local-review-ui",
        "本人删除分类并迁移其账单",
        [{"category_id": identifier, "replacement_id": replacement}],
    ):
        active_category(db.connection, identifier)
        categories, bills, current_token = category_deletion_state(db.connection, identifier)
        if token != current_token:
            raise APIError(409, "分类或关联账单已变化，请重新打开删除窗口核对")
        if bills and not replacement:
            raise APIError(400, "请先选择这些账单要迁移到的分类")
        if replacement:
            active_category(db.connection, replacement)
            if replacement in {c["id"] for c in categories}:
                raise APIError(400, "不能迁移到即将删除的分类或它的小类")
        for bill in bills:
            # Archived bills retain a valid classification too, without losing their archive state.
            db.connection.execute(
                "UPDATE bills SET category_id=?, updated_at=?, revision=revision+1 WHERE id=?",
                (replacement, now(), bill["id"]),
            )
        for category in categories:
            if category["is_active"]:
                db.connection.execute(
                    "UPDATE categories SET is_active=0, updated_at=?, revision=revision+1 "
                    "WHERE id=?",
                    (now(), category["id"]),
                )
    return {"categories": category_rows(db.connection)}


def category_spending(connection, identifier):
    category = active_category(connection, identifier)
    records = spending_records(connection, "(c.id=? OR c.parent_id=?)", (identifier, identifier))
    return {
        "category": category,
        "records": records,
        "total_cents": sum(r["personal_net_cents"] for r in records),
    }


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, database_path, port):
        self.database_path = Path(database_path).resolve()
        self.read_cache = ReadCache(self.database_path)
        self.csrf_token = secrets.token_urlsafe(32)
        super().__init__(("127.0.0.1", port), Handler)

    def server_close(self):
        super().server_close()
        self.read_cache.close()

    @property
    def allowed_hosts(self):
        return {f"127.0.0.1:{self.server_port}", f"localhost:{self.server_port}"}


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalAccounting"

    def log_message(self, format, *args):
        pass

    def respond(self, status, data, content_type="application/json; charset=utf-8"):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; "
            "img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; "
            "frame-ancestors 'none'; form-action 'self'",
        )
        self.end_headers()
        self.wfile.write(body)

    def dispatch(self, write=False):
        db = None
        try:
            if self.headers.get("Host") not in self.server.allowed_hosts:
                raise APIError(403, "仅允许本机访问")
            origin = self.headers.get("Origin")
            if origin is not None and origin not in {
                "http://" + host for host in self.server.allowed_hosts
            }:
                raise APIError(403, "拒绝跨站请求")
            if self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise APIError(403, "拒绝跨站请求")
            path = urlsplit(self.path).path
            normalized_path = path.rstrip("/") or "/"
            ui_path = normalized_path in {
                "/",
                "/overview",
                "/bills",
                "/categories",
                "/update-history",
            } or bool(re.fullmatch(r"/categories/[A-Za-z0-9_-]{1,100}", normalized_path))
            if not write and (ui_path or path.startswith("/assets/")):
                root = files("accounting").joinpath("static", "dist")
                if ui_path:
                    asset, mime = root.joinpath("index.html"), "text/html"
                    if not asset.is_file():
                        raise APIError(503, "前端尚未构建，请先运行 make build-ui")
                else:
                    match = re.fullmatch(r"/assets/([A-Za-z0-9_-]+\.(js|css))", path)
                    if match is None:
                        raise APIError(404, "静态资源不存在")
                    asset = root.joinpath("assets", match[1])
                    mime = {"js": "text/javascript", "css": "text/css"}[match[2]]
                    if not asset.is_file():
                        raise APIError(404, "静态资源不存在")
                return self.respond(200, asset.read_bytes(), mime + "; charset=utf-8")
            if not write and path == "/api/session":
                return self.respond(
                    200,
                    {
                        "csrf_token": self.server.csrf_token,
                        "database": self.server.database_path.name,
                    },
                )
            payload = None
            cache_ticket = None
            if write:
                if not secrets.compare_digest(
                    self.headers.get("X-Accounting-CSRF", ""), self.server.csrf_token
                ):
                    raise APIError(403, "安全校验失效，请刷新页面")
                if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                    raise APIError(415, "只接受 JSON 请求")
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 16384:
                        raise ValueError()
                    payload = json.loads(self.rfile.read(length))
                except (ValueError, UnicodeDecodeError) as error:
                    raise APIError(400, "请求内容不合法或过长") from error
                if not isinstance(payload, dict):
                    raise APIError(400, "请求必须是 JSON 对象")
            parameters = {
                key: values[-1]
                for key, values in parse_qs(urlsplit(self.path).query, max_num_fields=20).items()
            }
            if not write:
                cache_key = (path, tuple(sorted(parameters.items())))
                cache_generation, body = self.server.read_cache.lookup(cache_key)
                if body is not None:
                    return self.respond(200, body)
                cache_ticket = (cache_key, cache_generation)
            db = Database(self.server.database_path, readonly=not write)
            if not write:
                db.connection.execute("BEGIN")
            if not write and path == "/api/bills":
                result = list_bills(db.connection, parameters)
            elif not write and path == "/api/spending":
                if "year" in parameters and "month" in parameters:
                    raise APIError(400, "请选择月份或年份，不能同时指定")
                result = (
                    annual_spending_overview(db.connection, parameters["year"])
                    if "year" in parameters
                    else spending_overview(db.connection, parameters.get("month"))
                )
            elif not write and path == "/api/categories":
                result = {"categories": category_rows(db.connection)}
                if parameters.get("usage") == "all":
                    result["usage"] = category_usage(db.connection)
            elif write and path == "/api/spending-filter":
                result = update_monthly_spending_filter(db, payload)
            elif not write and path == "/api/history":
                result = history_page(db.connection, parameters)
            elif write and path == "/api/bills/confirm-page":
                result = confirm_bill_page(db, parameters, payload)
            elif path.startswith("/api/bills/") and "/" not in path.removeprefix("/api/bills/"):
                bill_id = path.removeprefix("/api/bills/")
                result = (
                    update_bill(db, bill_id, payload)
                    if write
                    else bill_detail(db.connection, bill_id)
                )
            elif write and path == "/api/categories":
                result = create_category(db, payload)
            elif path.startswith("/api/categories/"):
                parts = path.removeprefix("/api/categories/").split("/")
                if len(parts) == 1:
                    result = (
                        update_category(db, parts[0], payload)
                        if write
                        else category_detail(db.connection, parts[0])
                    )
                elif len(parts) == 2 and parts[1] == "delete" and write:
                    result = delete_category(db, parts[0], payload)
                elif len(parts) == 2 and parts[1] == "spending" and not write:
                    result = category_spending(db.connection, parts[0])
                else:
                    raise APIError(404, "分类接口不存在")
            else:
                raise APIError(404, "页面或接口不存在")
            body = json.dumps(result, ensure_ascii=False).encode()
            if cache_ticket is not None:
                db.close()
                db = None
                self.server.read_cache.remember(*cache_ticket, body)
            self.respond(200, body)
        except APIError as error:
            self.respond(error.status, {"error": str(error)})
        except sqlite3.IntegrityError:
            self.respond(
                422,
                {
                    "error": (
                        "修改不符合数据库约束：请检查分类是否重复或为“其他”、"
                        "资金方向，以及已有退款或垫付关联"
                    )
                },
            )
        except (ValueError, TypeError):
            self.respond(400, {"error": "请求参数不合法"})
        except (sqlite3.Error, OSError, RuntimeError):
            self.respond(500, {"error": "本地数据库暂时无法访问，修改未确认保存，请重新加载检查"})
        finally:
            if db is not None:
                db.close()

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch(write=True)


def backup_database(path):
    path = Path(path).resolve()
    destination = path.parent / "backups"
    destination.mkdir(exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    target = destination / f"before-ui-{timestamp}-{uuid4().hex[:8]}.sqlite3"
    source = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    try:
        backup = sqlite3.connect(target)
        try:
            source.backup(backup)
        finally:
            backup.close()
    finally:
        source.close()
    return target


def serve(database_path, port=8765):
    integer(port, 1, 65535, "端口")
    server = LocalServer(database_path, port)
    try:
        backup = backup_database(database_path)
        database = Database(database_path)
        database.close()
        print(f"生活账本：http://127.0.0.1:{server.server_port}", flush=True)
        print(f"仅本机访问；启动前备份：{backup}", flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
