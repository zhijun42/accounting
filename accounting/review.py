"""Read evidence and execute explicitly authored AI decisions; never infer them."""

from pathlib import Path
from typing import Literal, NotRequired, TypedDict
from uuid import uuid4
import argparse
import json

from .database import Database, json_text, now
from .ingest import insert
from .operations import merge_bills, update_bill_fields, user_edited_fields
from .web import backup_database


class Evidence(TypedDict, total=False):
    raw_record_id: str
    note: str


class ReviewResult(TypedDict):
    topic: str
    status: Literal["open", "resolved"]


class ReviewQuestion(TypedDict):
    topic: str
    reason: str


class QuestionResolution(TypedDict):
    id: str
    revision: int
    status: Literal["resolved", "dismissed"]


class ReviewDecision(TypedDict):
    bill_id: str
    reason: str
    evidence: list[Evidence]
    changes: NotRequired[dict[str, str | None]]
    merge_into: NotRequired[str]
    source_roles: NotRequired[dict[str, Literal["order", "payment", "funding", "snapshot"]]]
    review: NotRequired[ReviewResult]
    questions: NotRequired[list[ReviewQuestion]]
    resolve_items: NotRequired[list[QuestionResolution]]


def review_policy(connection):
    database_path = next(
        (r["file"] for r in connection.execute("PRAGMA database_list") if r["name"] == "main"), ""
    )
    path = Path(database_path).parent / "review-policy.json"
    if not database_path or not path.is_file():
        return {}
    policy = json.loads(path.read_text())
    if not isinstance(policy, dict) or policy.get("version") != 1:
        raise ValueError("Unsupported local review policy")
    return policy


def read_bill(connection, bill_id):
    bill = connection.execute("SELECT * FROM bills WHERE id=?", (bill_id,)).fetchone()
    if bill is None:
        raise ValueError("Unknown bill ID")
    sources = [
        dict(row)
        for row in connection.execute(
            """
        SELECT r.*,s.id source_id,s.bill_id,s.role,s.is_primary,s.match_method,
               s.evidence_json match_evidence_json,a.provider
        FROM bill_sources s JOIN raw_records r ON r.id=s.raw_record_id
        JOIN accounts a ON a.id=r.account_id WHERE s.bill_id=? ORDER BY s.is_primary DESC,s.id
    """,
            (bill_id,),
        )
    ]
    return {
        "bill": dict(bill),
        "sources": sources,
        "review_items": [
            dict(r)
            for r in connection.execute(
                "SELECT * FROM review_items WHERE bill_id=? ORDER BY id", (bill_id,)
            )
        ],
        "history": [
            dict(r)
            for r in connection.execute(
                """
                SELECT u.*,b.actor_type,b.actor_label FROM updates u
                JOIN change_batches b ON b.id=u.batch_id
                WHERE (u.entity_table='bills' AND u.entity_id=?) OR
                    (u.entity_table IN ('bill_sources','review_items') AND
                     (json_extract(u.before_json,'$.bill_id')=?
                      OR json_extract(u.after_json,'$.bill_id')=?))
                ORDER BY u.id
            """,
                (bill_id, bill_id, bill_id),
            )
        ],
        "user_edited_fields": sorted(user_edited_fields(connection, bill_id)),
    }


def snapshot(
    connection,
    start,
    end,
    limit=200,
    bill_ids=None,
    *,
    offset=0,
    query="",
    provider=None,
    include_deleted=False,
):
    if (
        not start
        or not end
        or not Database.valid_usage_date(start)
        or not Database.valid_usage_date(end)
        or start > end
    ):
        raise ValueError("Invalid date range")
    if type(limit) is not int or limit <= 0 or type(offset) is not int or offset < 0:
        raise ValueError("Use a positive page size and non-negative offset")
    clauses, values = ([] if include_deleted else ["b.deleted_at IS NULL"]), []
    if bill_ids is not None:
        if (
            type(bill_ids) is not list
            or not bill_ids
            or any(not isinstance(i, str) or not i for i in bill_ids)
            or len(set(bill_ids)) != len(bill_ids)
        ):
            raise ValueError("Select distinct bill IDs")
        clauses.append("b.id IN (" + ",".join("?" for _ in bill_ids) + ")")
        values.extend(bill_ids)
    else:
        clauses.append("date(b.paid_at,'+8 hours') BETWEEN ? AND ?")
        values.extend([start, end])
        if provider:
            clauses.append(
                "EXISTS(SELECT 1 FROM bill_sources s JOIN raw_records r ON r.id=s.raw_record_id "
                "JOIN accounts a ON a.id=r.account_id WHERE s.bill_id=b.id AND a.provider=?)"
            )
            values.append(provider)
        if query:
            escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            clauses.append("""(b.description LIKE ? ESCAPE '\\'
                OR b.counterparty LIKE ? ESCAPE '\\' OR EXISTS(
                SELECT 1 FROM bill_sources s JOIN raw_records r ON r.id=s.raw_record_id
                WHERE s.bill_id=b.id AND
                (r.description LIKE ? ESCAPE '\\' OR r.counterparty LIKE ? ESCAPE '\\' OR
                 r.transaction_id LIKE ? ESCAPE '\\'
                 OR r.merchant_order_id LIKE ? ESCAPE '\\')))""")
            values.extend(["%" + escaped + "%"] * 6)
    where = " AND ".join(clauses) or "1"
    total = connection.execute(f"SELECT COUNT(*) FROM bills b WHERE {where}", values).fetchone()[0]
    if bill_ids is not None and total != len(bill_ids):
        raise ValueError("Some selected bills are missing or deleted")
    page_size, page_offset = (len(bill_ids), 0) if bill_ids is not None else (limit, offset)
    identifiers = connection.execute(
        f"SELECT b.id FROM bills b WHERE {where} "
        "ORDER BY b.paid_at DESC,b.id DESC LIMIT ? OFFSET ?",
        [*values, page_size, page_offset],
    ).fetchall()
    return {
        "version": 2,
        "start": start,
        "end": end,
        "limit": page_size,
        "offset": page_offset,
        "total": total,
        "items": [read_bill(connection, r["id"]) for r in identifiers],
        "categories": [
            dict(r)
            for r in connection.execute("SELECT * FROM categories ORDER BY sort_order,name,id")
        ],
        "review_policy": review_policy(connection),
    }


def add_item(db, bill_id, topic, reason, proposal, evidence, batch_id, resolved=False):
    stamp = now()
    revision = db.connection.execute(
        "SELECT revision FROM bills WHERE id=?", (bill_id,)
    ).fetchone()[0]
    insert(
        db.connection,
        "review_items",
        {
            "id": str(uuid4()),
            "bill_id": bill_id,
            "topic": topic,
            "status": "resolved" if resolved else "open",
            "reason": reason,
            "proposal_json": json_text(proposal),
            "evidence_json": json_text(evidence),
            "bill_revision": revision,
            "resolved_batch_id": batch_id if resolved else None,
            "created_at": stamp,
            "updated_at": stamp,
        },
    )


def check_review_result(review):
    if type(review) is not dict or set(review) != {"topic", "status"}:
        raise ValueError("A review needs an explicit topic and status")
    if review["topic"] not in (
        "nature",
        "category",
        "matching",
        "duplicate",
        "parsing",
        "personal_share",
        "refund_allocation",
    ) or review["status"] not in ("open", "resolved"):
        raise ValueError("Invalid review topic or status")


def check_review_details(decision: ReviewDecision, item):
    if "review" in decision:
        check_review_result(decision["review"])
    questions = decision.get("questions", [])
    if type(questions) is not list:
        raise ValueError("Questions must be an explicit list")
    for question in questions:
        if (
            type(question) is not dict
            or set(question) != {"topic", "reason"}
            or not isinstance(question["reason"], str)
            or not question["reason"].strip()
        ):
            raise ValueError("Each question needs an explicit topic and reason")
        check_review_result({"topic": question["topic"], "status": "open"})

    resolutions = decision.get("resolve_items", [])
    questions_by_id = {q["id"]: q for q in item["review_items"]}
    if type(resolutions) is not list:
        raise ValueError("Explicit question resolutions must be a list")
    seen = set()
    for resolution in resolutions:
        if type(resolution) is not dict or set(resolution) != {"id", "revision", "status"}:
            raise ValueError("Resolve a question by ID, revision and status")
        identifier = resolution["id"]
        if not isinstance(identifier, str):
            raise ValueError("Question IDs must be text")
        question = questions_by_id.get(identifier)
        if identifier in seen or question is None or question["status"] != "open":
            raise ValueError("Question is missing, already closed or stale")
        if (
            type(resolution["revision"]) is not int
            or resolution["revision"] != question["revision"]
            or resolution["status"] not in ("resolved", "dismissed")
        ):
            raise ValueError("Invalid question revision or resolution")
        seen.add(identifier)


def check_review_plan(sample, decisions: list[ReviewDecision]):
    if type(sample) is not dict or sample.get("version") != 2:
        raise ValueError(
            "Use a fresh version 2 snapshot; legacy rule-based plans are not supported"
        )
    if type(decisions) is not list or not decisions:
        raise ValueError("Provide explicit decisions")
    items = {item["bill"]["id"]: item for item in sample["items"]}
    by_id: dict[str, ReviewDecision] = {}
    required: set[str] = set()
    allowed = {
        "bill_id",
        "reason",
        "evidence",
        "changes",
        "merge_into",
        "source_roles",
        "review",
        "questions",
        "resolve_items",
    }
    raw_owners = {
        source["id"]: identifier for identifier, item in items.items() for source in item["sources"]
    }
    for decision in decisions:
        if type(decision) is not dict or set(decision) - allowed:
            raise ValueError(
                "Unsupported decision fields; submit explicit operations, not legacy plans"
            )
        identifier = decision.get("bill_id")
        if not isinstance(identifier, str) or identifier not in items or identifier in by_id:
            raise ValueError("Use distinct bill IDs from the snapshot")
        if not isinstance(decision.get("reason"), str) or not decision["reason"].strip():
            raise ValueError("An authored reason is required")
        evidence = decision.get("evidence")
        if type(evidence) is not list or not evidence:
            raise ValueError("Explicit evidence is required")
        for entry in evidence:
            if type(entry) is not dict or set(entry) - {"raw_record_id", "note"} or not entry:
                raise ValueError("Evidence must reference raw records or an authored note")
            if "note" in entry and (
                not isinstance(entry["note"], str) or not entry["note"].strip()
            ):
                raise ValueError("Evidence notes must not be blank")
            if "raw_record_id" in entry:
                if (
                    not isinstance(entry["raw_record_id"], str)
                    or entry["raw_record_id"] not in raw_owners
                ):
                    raise ValueError("Read referenced evidence into the snapshot first")
                required.add(raw_owners[entry["raw_record_id"]])
        if not any(
            key in decision
            for key in ("changes", "merge_into", "review", "questions", "resolve_items")
        ):
            raise ValueError("A decision must contain an explicit operation or review")
        if "merge_into" in decision:
            target = decision["merge_into"]
            if (
                not isinstance(target, str)
                or target not in items
                or target == identifier
                or "changes" in decision
            ):
                raise ValueError("Choose a distinct, read target; do not edit a discarded bill")
            required.add(target)
        elif "source_roles" in decision:
            raise ValueError("Source roles only apply to a merge")
        check_review_details(decision, items[identifier])
        by_id[identifier] = decision
        required.add(identifier)
    if any(
        d.get("merge_into") in by_id and "merge_into" in by_id[d["merge_into"]] for d in decisions
    ):
        raise ValueError("Specify the final merge target directly, without chains or cycles")
    return items, by_id, required


def check_review_state(connection, sample, items, decisions: dict[str, ReviewDecision], required):
    if review_policy(connection) != sample.get("review_policy", {}):
        raise ValueError("Review policy changed; read a fresh snapshot")
    for identifier in required:
        current = read_bill(connection, identifier)
        if (
            current["bill"] != items[identifier]["bill"]
            or current["sources"] != items[identifier]["sources"]
        ):
            raise ValueError("Bill or referenced evidence changed; read a fresh snapshot")
    for identifier, decision in decisions.items():
        questions = {q["id"]: q for q in items[identifier]["review_items"]}
        for resolution in decision.get("resolve_items", []):
            current = connection.execute(
                "SELECT * FROM review_items WHERE id=?", (resolution["id"],)
            ).fetchone()
            if current is None or dict(current) != questions[resolution["id"]]:
                raise ValueError("Question is missing, already closed or stale")


def record_review(db, bill_id, review: ReviewResult, reason, decision: ReviewDecision, batch_id):
    add_item(
        db,
        bill_id,
        review["topic"],
        reason,
        decision,
        decision["evidence"],
        batch_id,
        review["status"] == "resolved",
    )


def resolve_items(db, resolutions: list[QuestionResolution], batch_id):
    for resolution in resolutions:
        db.connection.execute(
            "UPDATE review_items SET status=?,resolved_batch_id=?,updated_at=?,revision=revision+1 "
            "WHERE id=?",
            (resolution["status"], batch_id, now(), resolution["id"]),
        )


def apply_review(db, sample, decisions: list[ReviewDecision]):
    items, by_id, required = check_review_plan(sample, decisions)
    report = {
        "selected": len(decisions),
        "updated": 0,
        "merged": 0,
        "reviewed": 0,
        "questions": 0,
        "resolved": 0,
    }
    with db.batch(
        actor_type="ai",
        actor_label="AI Agent · 逐笔账单核对",
        reason="执行 AI 显式决定；不推断使用日期或本人承担金额",
    ) as batch_id:
        report["batch_id"] = batch_id
        check_review_state(db.connection, sample, items, by_id, required)
        for identifier, decision in by_id.items():
            db.explain(
                decision["reason"], {**decision, "review_policy": sample.get("review_policy", {})}
            )
            if "changes" in decision:
                # Earlier merges can advance a target's revision within this locked transaction.
                revision = db.connection.execute(
                    "SELECT revision FROM bills WHERE id=?", (identifier,)
                ).fetchone()[0]
                changed = update_bill_fields(db, identifier, revision, decision["changes"])
                report["updated"] += bool(changed)
            if "merge_into" in decision:
                target = decision["merge_into"]
                revisions = {
                    r["id"]: r["revision"]
                    for r in db.connection.execute(
                        "SELECT id,revision FROM bills WHERE id IN (?,?)", (identifier, target)
                    )
                }
                merge_bills(
                    db,
                    identifier,
                    target,
                    revisions[identifier],
                    revisions[target],
                    decision.get("source_roles"),
                )
                report["merged"] += 1
            resolve_items(db, decision.get("resolve_items", []), batch_id)
            report["resolved"] += len(decision.get("resolve_items", []))
            if "review" in decision:
                record_review(
                    db, identifier, decision["review"], decision["reason"], decision, batch_id
                )
                report["reviewed"] += decision["review"]["topic"] in {"nature", "category"}
            for question in decision.get("questions", []):
                record_review(
                    db,
                    identifier,
                    {"topic": question["topic"], "status": "open"},
                    question["reason"],
                    decision,
                    batch_id,
                )
                report["questions"] += 1
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("snapshot", "apply"))
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--sample", type=Path, required=True)
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--start", default="2026-04-01")
    parser.add_argument("--end", default="2026-09-30")
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--query", default="")
    parser.add_argument("--provider")
    parser.add_argument("--bill-id", action="append")
    parser.add_argument("--include-deleted", action="store_true")
    args = parser.parse_args()
    if args.command == "snapshot":
        db = Database(args.database, readonly=True)
        try:
            data = snapshot(
                db.connection,
                args.start,
                args.end,
                args.limit,
                args.bill_id,
                offset=args.offset,
                query=args.query,
                provider=args.provider,
                include_deleted=args.include_deleted,
            )
            args.sample.parent.mkdir(parents=True, exist_ok=True)
            args.sample.write_text(json.dumps(data, ensure_ascii=False, indent=2))
            print(
                json.dumps(
                    {
                        "selected": len(data["items"]),
                        "total": data["total"],
                        "sample": str(args.sample),
                    },
                    ensure_ascii=False,
                )
            )
        finally:
            db.close()
        return
    if args.plan is None or args.report is None:
        parser.error("apply requires --plan and --report")
    sample, plan = json.loads(args.sample.read_text()), json.loads(args.plan.read_text())
    if type(plan) is not dict or set(plan) != {"version", "decisions"} or plan["version"] != 2:
        parser.error("apply requires an explicit version 2 plan")
    backup = backup_database(args.database)
    db = Database(args.database)
    try:
        result = apply_review(db, sample, plan["decisions"])
        result["backup"] = str(backup)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, ensure_ascii=False, indent=2))
        print(json.dumps(result, ensure_ascii=False))
    finally:
        db.close()


if __name__ == "__main__":
    main()
