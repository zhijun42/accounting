CREATE TABLE monthly_spending_filters (
    id TEXT PRIMARY KEY CHECK(id GLOB '[1-9][0-9][0-9][0-9]-[0-1][0-9]'
        AND substr(id, 6, 2) BETWEEN '01' AND '12'),
    excluded_bill_ids_json TEXT NOT NULL CHECK(json_valid(excluded_bill_ids_json)
        AND json_type(excluded_bill_ids_json) = 'array'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0)
) STRICT;
