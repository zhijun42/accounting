import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { money } from "../format";
import type { Spending } from "../models";

type Props = {
  data: Spending;
  token: string;
  onClose: () => void;
  onSaved: (data: Spending) => void;
  onDirty?: ((dirty: boolean) => void) | undefined;
  onBusy?: ((busy: boolean) => void) | undefined;
};

export function MonthlySpendingFilter({
  data,
  token,
  onClose,
  onSaved,
  onDirty,
  onBusy,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(
    () => new Set(data.excluded_records.map((record) => record.id)),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const changed = useRef(false);
  const records = [...data.records, ...data.excluded_records].sort(
    (a, b) =>
      b.personal_net_cents - a.personal_net_cents || a.id.localeCompare(b.id),
  );
  const search = query.trim().toLocaleLowerCase();
  const visible = records.filter((record) =>
    [
      record.description,
      record.counterparty,
      record.category_name,
      record.parent_category_name,
    ].some((value) => value?.toLocaleLowerCase().includes(search)),
  );
  const excludedAmount = records.reduce(
    (sum, record) =>
      sum + (selected.has(record.id) ? record.personal_net_cents : 0),
    0,
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  function select(next: Set<string>) {
    setSelected(next);
    changed.current = true;
    onDirty?.(true);
  }
  function cancel() {
    if (
      !saving &&
      (!changed.current ||
        window.confirm("排除清单还有未保存的修改。放弃修改吗？"))
    )
      onClose();
  }
  return (
    <dialog
      ref={dialog}
      className="monthly-filter-dialog"
      aria-labelledby="monthly-filter-title"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (saving) return;
          setSaving(true);
          onBusy?.(true);
          setError("");
          void api
            .updateSpendingFilter(
              data.month,
              data.filter_revision,
              [...selected].sort(),
              token,
            )
            .then((result) => {
              onDirty?.(false);
              onSaved(result);
            })
            .catch((error) => setError(errorMessage(error)))
            .finally(() => {
              setSaving(false);
              onBusy?.(false);
            });
        }}
      >
        <div className="dialog-heading">
          <h2 id="monthly-filter-title">{data.month} · 排除一次性支出</h2>
          <p>
            勾选要排除的具体账单，按本人净花费从高到低排列。清单按月保存在本地，只影响月度概览，不修改账单或年度统计。
          </p>
        </div>
        <fieldset disabled={saving}>
          <input
            type="search"
            aria-label="搜索要排除的支出"
            value={query}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索房租、商品或商铺"
            autoFocus
          />
          <div className="monthly-filter-summary" aria-live="polite">
            <span>
              已选 {selected.size} 笔 · {money(excludedAmount)}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => select(new Set())}
              disabled={!selected.size || saving}
            >
              清空选择
            </button>
          </div>
          <div
            className="monthly-filter-records"
            role="region"
            aria-label="可排除的月度账单"
            tabIndex={0}
          >
            {visible.map((record) => (
              <label className="monthly-filter-record" key={record.id}>
                <input
                  type="checkbox"
                  checked={selected.has(record.id)}
                  disabled={
                    saving || (!selected.has(record.id) && selected.size >= 300)
                  }
                  aria-label={`排除${record.description || record.counterparty}，${money(record.personal_net_cents)}`}
                  onChange={(event) => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(record.id);
                    else next.delete(record.id);
                    select(next);
                  }}
                />
                <span className="monthly-filter-description">
                  <strong>{record.description || record.counterparty}</strong>
                  <small>
                    {record.effective_usage_date} ·{" "}
                    {record.counterparty || "商铺未提供"}
                  </small>
                  <small>
                    {[record.parent_category_name, record.category_name]
                      .filter(Boolean)
                      .join(" / ")}
                  </small>
                </span>
                <span className="monthly-filter-amount">
                  {money(record.personal_net_cents)}
                </span>
              </label>
            ))}
            {!visible.length && (
              <p className="spending-empty">没有符合条件的支出。</p>
            )}
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <button type="button" className="secondary-button" onClick={cancel}>
              取消
            </button>
            <button type="submit" className="primary-button">
              {saving ? "正在保存…" : "保存排除清单"}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}
