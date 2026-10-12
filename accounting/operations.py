"""Execute explicit mutations inside an existing audit transaction."""

import json

from .database import now
from .ingest import insert


AI_FIELDS = {
    "kind",
    "direction",
    "payment_status",
    "category_id",
    "description",
    "counterparty",
    "notes",
    "inclusion_status",
    "exclusion_reason",
    "payment_account_id",
}
USER_FIELDS = AI_FIELDS | {
    "usage_date",
    "personal_base_cents",
    "review_status",
    "classification_locked",
}
TEXT_FIELD_MAX_CHARACTERS = {
    "description": 500,
    "notes": 2000,
    "exclusion_reason": 500,
    "category_id": 100,
    "counterparty": 500,
    "payment_account_id": 100,
}


def user_edited_fields(connection, bill_id):
    fields = set()
    for row in connection.execute(
        """
        SELECT u.before_json,u.after_json FROM updates u JOIN change_batches b ON b.id=u.batch_id
        WHERE u.entity_table='bills' AND u.entity_id=? AND u.operation='update'
            AND b.actor_type='user'
    """,
        (bill_id,),
    ):
        before, after = json.loads(row["before_json"]), json.loads(row["after_json"])
        fields.update(
            key
            for key in after
            if before.get(key) != after[key]
            and key not in {"revision", "updated_at", "category_path"}
        )
    return fields


def active_bill(db, bill_id, revision):
    if not db.context:
        raise RuntimeError("An audit transaction is required")
    row = db.connection.execute(
        "SELECT * FROM bills WHERE id=? AND deleted_at IS NULL", (bill_id,)
    ).fetchone()
    if row is None or type(revision) is not int or row["revision"] != revision:
        raise ValueError("Bill is missing, deleted or has a stale revision")
    return dict(row)


def update_bill_fields(db, bill_id, revision, changes):
    old = active_bill(db, bill_id, revision)
    allowed = USER_FIELDS if db.context["actor_type"] == "user" else AI_FIELDS
    if type(changes) is not dict or set(changes) - allowed:
        raise ValueError("Unsupported bill fields")
    for field, max_characters in TEXT_FIELD_MAX_CHARACTERS.items():
        if field in changes and changes[field] is not None:
            if not isinstance(changes[field], str) or len(changes[field]) > max_characters:
                raise ValueError("Invalid " + field)
    if "description" in changes and (
        not changes["description"] or not changes["description"].strip()
    ):
        raise ValueError("Description must not be blank")
    changed = {key: value for key, value in changes.items() if old[key] != value}
    if db.context["actor_type"] != "user" and changed:
        if old["classification_locked"] or old["review_status"] == "user_confirmed":
            raise ValueError("Do not overwrite a personally confirmed bill")
        if set(changed).intersection(user_edited_fields(db.connection, bill_id)):
            raise ValueError("Do not overwrite personal edits, even before confirmation")
    if changed:
        assignments = ",".join(f"{key}=?" for key in changed)
        db.connection.execute(
            f"UPDATE bills SET {assignments},updated_at=?,revision=revision+1 WHERE id=?",
            [*changed.values(), now(), bill_id],
        )
    return changed


def merge_bills(db, bill_id, target_id, revision, target_revision, source_roles):
    old = active_bill(db, bill_id, revision)
    active_bill(db, target_id, target_revision)
    if bill_id == target_id:
        raise ValueError("Cannot merge a bill into itself")
    if (
        old["classification_locked"]
        or old["review_status"] == "user_confirmed"
        or user_edited_fields(db.connection, bill_id)
    ):
        raise ValueError("Do not discard personal edits while merging")
    if (
        any(old[field] is not None for field in ("usage_date", "personal_base_cents", "notes"))
        or old["inclusion_status"] != "included"
    ):
        raise ValueError("Do not discard personal details while merging")
    if db.connection.execute(
        "SELECT 1 FROM bill_relations WHERE origin_bill_id=? OR related_bill_id=?",
        (bill_id, bill_id),
    ).fetchone():
        raise ValueError("Allocated bills require an explicit allocation migration")
    sources = [
        dict(row)
        for row in db.connection.execute("SELECT * FROM bill_sources WHERE bill_id=?", (bill_id,))
    ]
    if (
        not sources
        or type(source_roles) is not dict
        or set(source_roles) != {s["raw_record_id"] for s in sources}
    ):
        raise ValueError("Explicit roles are required for every moved source")
    if any(
        role not in {"order", "payment", "funding", "snapshot"} for role in source_roles.values()
    ):
        raise ValueError("Invalid source role")
    # Immediate identity triggers cannot move same-event snapshots
    # through a temporarily split group.
    db.connection.execute("DELETE FROM bill_sources WHERE bill_id=?", (bill_id,))
    for source in sources:
        source.update(
            bill_id=target_id,
            is_primary=0,
            role=source_roles[source["raw_record_id"]],
            match_method="manual",
            evidence_json=db.context["evidence"],
        )
        insert(db.connection, "bill_sources", source)
    db.connection.execute(
        "UPDATE bills SET deleted_at=?,merged_into_bill_id=?,updated_at=?,revision=revision+1 "
        "WHERE id=?",
        (now(), target_id, now(), bill_id),
    )
    db.connection.execute(
        "UPDATE bills SET updated_at=?,revision=revision+1 WHERE id=?", (now(), target_id)
    )
