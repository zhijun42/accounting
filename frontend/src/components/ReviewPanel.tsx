import { useEffect, useRef, useState } from "react";
import { APIError, errorMessage } from "../api";
import {
  categorySelection,
  dateText,
  directions,
  kinds,
  money,
  parseMoney,
  payments,
  reviewLabel,
} from "../format";
import { inclusionSchema, paymentSchema } from "../models";
import type { BillUpdate, Category, Detail } from "../models";
import { History, Options, SourcePill, Sources } from "./shared";

type Draft = Omit<
  BillUpdate,
  | "revision"
  | "confirm"
  | "category_id"
  | "personal_base_cents"
  | "usage_date"
  | "notes"
  | "exclusion_reason"
> & {
  root: string;
  child: string;
  personal: string;
  usage: string;
  notes: string;
  exclusion: string;
};
type TransactionType = Pick<Draft, "kind" | "direction">;
const transactionTypes: (TransactionType & { label: string })[] = [
  { kind: "expense", direction: "outflow", label: "消费" },
  { kind: "income", direction: "inflow", label: "收入（保存后隐藏）" },
  { kind: "refund", direction: "inflow", label: "退款" },
  { kind: "reimbursement", direction: "inflow", label: "垫付归还" },
  {
    kind: "internal_transfer",
    direction: "inflow",
    label: "内部转入（保存后隐藏）",
  },
  {
    kind: "internal_transfer",
    direction: "outflow",
    label: "内部转出（保存后隐藏）",
  },
  {
    kind: "internal_transfer",
    direction: "none",
    label: "内部转账（不计收支，保存后隐藏）",
  },
  { kind: "debt_repayment", direction: "outflow", label: "还款" },
  { kind: "investment", direction: "outflow", label: "投资买入" },
  { kind: "investment", direction: "inflow", label: "投资赎回" },
  { kind: "investment", direction: "none", label: "投资理财（不计收支）" },
];
const transactionKey = ({ kind, direction }: TransactionType) =>
  `${kind}:${direction}`;

type Props = {
  detail: Detail;
  categories: Category[];
  open: boolean;
  saving: boolean;
  dirty: boolean;
  assigned: string | null;
  confirmLabel?: string;
  onDirty: (dirty: boolean) => void;
  onSave: (payload: BillUpdate) => Promise<void>;
  onReload: () => void;
  onClose: () => void;
  onAddCategory: (parent: string) => void;
  onManageCategories?: () => void;
};

export function ReviewPanel({
  detail,
  categories,
  open,
  saving,
  dirty,
  assigned,
  confirmLabel = "确认并下一笔",
  onDirty,
  onSave,
  onReload,
  onClose,
  onAddCategory,
  onManageCategories,
}: Props) {
  const { bill } = detail;
  const [draft, setDraft] = useState<Draft>(() => ({
    description: bill.description ?? "",
    kind: bill.kind,
    direction: bill.direction,
    payment_status: bill.payment_status,
    ...categorySelection(bill.category_id, categories),
    personal:
      bill.personal_base_cents === null
        ? ""
        : (bill.personal_base_cents / 100).toFixed(2),
    usage: bill.usage_date ?? "",
    notes: bill.notes ?? "",
    inclusion_status: bill.inclusion_status,
    exclusion: bill.exclusion_reason ?? "",
  }));
  const [error, setError] = useState("");
  const [categoryNeedsSelection, setCategoryNeedsSelection] = useState(false);
  const lastAssigned = useRef<string | null>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.scrollTo?.(0, 0);
  }, []);
  useEffect(() => {
    if (assigned && assigned !== lastAssigned.current) {
      setDraft((old) => ({
        ...old,
        ...categorySelection(assigned, categories),
      }));
      setCategoryNeedsSelection(false);
    }
    lastAssigned.current = assigned;
  }, [assigned, categories]);
  useEffect(() => {
    const selected = draft.child || draft.root;
    if (!selected) return;
    const next = categorySelection(selected, categories);
    if (draft.root === next.root && draft.child === next.child) return;
    setDraft((old) => ({ ...old, ...next }));
    if (!next.root) {
      setCategoryNeedsSelection(true);
      onDirty(true);
    }
  }, [categories, draft.child, draft.root, onDirty]);
  const change = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((old) => ({ ...old, [key]: value }));
    onDirty(true);
  };
  const expense = draft.kind === "expense";
  const sourceDirection = detail.sources[0]?.direction;
  const pendingDirection =
    sourceDirection && sourceDirection !== "unknown"
      ? sourceDirection
      : bill.direction;
  const typeOptions = [
    {
      kind: "pending" as const,
      direction: pendingDirection,
      label: `性质待定（${directions[pendingDirection]}）`,
    },
    ...transactionTypes,
  ];
  // Older drafts can contain a pair the new selector no longer offers for new edits.
  if (
    !typeOptions.some(
      (option) => transactionKey(option) === transactionKey(bill),
    )
  )
    typeOptions.push({
      kind: bill.kind,
      direction: bill.direction,
      label: `${kinds[bill.kind]}（账单现有方向：${directions[bill.direction]}）`,
    });
  async function save(confirm: boolean) {
    if (saving) return;
    setError("");
    try {
      if (expense && categoryNeedsSelection)
        throw new Error("原分类已删除，请重新选择消费分类。");
      const fields = {
        description: draft.description.trim() || null,
        kind: draft.kind,
        direction: draft.direction,
        payment_status: draft.payment_status,
        category_id: expense ? draft.child || draft.root || null : null,
        personal_base_cents: expense ? parseMoney(draft.personal) : null,
        usage_date: expense ? draft.usage || null : null,
        inclusion_status: draft.inclusion_status,
        exclusion_reason:
          draft.inclusion_status === "excluded"
            ? draft.exclusion.trim() || null
            : null,
        notes: draft.notes.trim() || null,
      };
      const hasChanges = (Object.keys(fields) as (keyof typeof fields)[]).some(
        (key) => fields[key] !== bill[key],
      );
      if (!confirm && !hasChanges) {
        onDirty(false);
        return;
      }
      if (!fields.description) throw new Error("请填写消费标题");
      await onSave({
        ...fields,
        revision: bill.revision,
        description: fields.description,
        confirm,
      });
    } catch (error) {
      setError(
        errorMessage(error) +
          (error instanceof APIError && error.status === 409
            ? " 当前输入已保留；点击右上角刷新后重新核对。"
            : ""),
      );
    }
  }
  return (
    <aside
      ref={panel}
      id="detail-panel"
      data-scroll-key="review-panel"
      className={`detail-panel${open ? " open" : ""}`}
      aria-label="逐笔核对"
      aria-busy={saving}
    >
      <div className="detail-heading">
        <div>
          <h2>逐笔核对</h2>
          <small>{dirty ? "未保存修改" : reviewLabel(bill)}</small>
        </div>
        <div>
          <button
            type="button"
            disabled={saving}
            onClick={onReload}
            aria-label="重新加载这笔记录"
            title="重新加载这笔记录"
          >
            ↻
          </button>
          <button
            type="button"
            className="detail-close"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭核对面板"
          >
            ×
          </button>
        </div>
      </div>
      <div className="detail-content">
        <SourcePill provider={bill.source_provider} />
        <div className="detail-amount">{money(bill.amount_cents)}</div>
        <h3 className="detail-description">
          {bill.description || bill.counterparty || "来源记录"}
        </h3>
        <p className="detail-date">
          {dateText(bill.paid_at, true)} · {directions[bill.direction]}
          {" · "}
          {bill.counterparty || "商铺未提供"}
        </p>
        <div className="source-hint">
          平台原分类：<strong>{bill.original_category || "未提供"}</strong>
          <br />
          原始状态：{bill.original_status || "未提供"}
          <br />
          原始数据不会因下面的修改而改变。
        </div>
        <div className="form-divider" />
        {detail.review_items.some(
          (item) => item.topic !== "personal_share",
        ) && (
          <section className="source-hint" aria-label="需要本人核对">
            <strong>需要本人核对</strong>
            {detail.review_items
              .filter((item) => item.topic !== "personal_share")
              .map((item) => (
                <p key={item.id}>{item.reason}</p>
              ))}
          </section>
        )}
        <form
          className="review-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(false);
          }}
        >
          <fieldset disabled={saving}>
            <label htmlFor="edit-description">消费标题</label>
            <input
              id="edit-description"
              value={draft.description}
              maxLength={500}
              autoComplete="off"
              placeholder="例如：一场脱口秀"
              onChange={(event) => change("description", event.target.value)}
            />
            <p className="field-help">
              修改展示标题，原始流水保留；保存后可查看修改历史。
            </p>
            <label htmlFor="edit-transaction-type">交易类型</label>
            <select
              id="edit-transaction-type"
              value={transactionKey(draft)}
              onChange={(event) => {
                const option = typeOptions.find(
                  (item) => transactionKey(item) === event.target.value,
                );
                if (!option) return;
                const { kind, direction } = option;
                setDraft((previous) => ({ ...previous, kind, direction }));
                onDirty(true);
              }}
            >
              {typeOptions.map((option) => (
                <option
                  key={transactionKey(option)}
                  value={transactionKey(option)}
                >
                  {option.label}
                </option>
              ))}
            </select>
            <label htmlFor="edit-payment">支付状态</label>
            <select
              id="edit-payment"
              value={draft.payment_status}
              onChange={(event) =>
                change(
                  "payment_status",
                  paymentSchema.parse(event.target.value),
                )
              }
            >
              <Options labels={payments} />
            </select>
            <div className="field-label">
              <label htmlFor="edit-root">生活分类</label>
              <div className="review-category-actions">
                {onManageCategories && (
                  <button
                    type="button"
                    className="text-button"
                    aria-haspopup="dialog"
                    onClick={onManageCategories}
                  >
                    管理分类
                  </button>
                )}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onAddCategory(draft.root)}
                >
                  ＋ 新分类
                </button>
              </div>
            </div>
            <div className="field-row">
              <select
                id="edit-root"
                aria-label="消费大类"
                disabled={!expense}
                value={draft.root}
                onChange={(event) => {
                  setDraft((old) => ({
                    ...old,
                    root: event.target.value,
                    child: "",
                  }));
                  if (event.target.value) setCategoryNeedsSelection(false);
                  onDirty(true);
                }}
              >
                <option value="">选择大类</option>
                {categories
                  .filter((item) => !item.parent_id)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
              <select
                id="edit-child"
                aria-label="消费小类"
                disabled={!expense || !draft.root}
                value={draft.child}
                onChange={(event) => change("child", event.target.value)}
              >
                <option value="">不细分小类</option>
                {categories
                  .filter((item) => item.parent_id === draft.root)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </div>
            <p className="field-help">
              {expense
                ? "大类必选，小类按需。没有合适的分类，可以自己添加。"
                : "先选择“消费”才能填写生活分类；转账、退款等单独核对资金性质。"}
            </p>
            {expense && categoryNeedsSelection && (
              <p className="form-error" role="status">
                原分类已删除，请重新选择消费分类。
              </p>
            )}
            <div className="field-row">
              <div>
                <label htmlFor="edit-usage">使用日期</label>
                <input
                  id="edit-usage"
                  type="date"
                  disabled={!expense}
                  value={draft.usage}
                  onChange={(event) => change("usage", event.target.value)}
                />
              </div>
              <div>
                <label htmlFor="edit-personal">本人承担（元）</label>
                <input
                  id="edit-personal"
                  inputMode="decimal"
                  disabled={!expense}
                  value={draft.personal}
                  onChange={(event) => change("personal", event.target.value)}
                  placeholder={`选填，确认时默认 ${money(bill.amount_cents)}`}
                  aria-describedby="personal-help"
                  autoComplete="off"
                />
              </div>
            </div>
            <p className="field-help">
              {draft.usage
                ? "使用日期由你填写。"
                : `未填使用日期，默认支付日期：${bill.effective_usage_date}。`}{" "}
              不确定可以晚些补充；年卡暂不分摊。
            </p>
            <p id="personal-help" className="field-help">
              本人承担金额选填，确认时留空按整笔金额记录；仅分摊或垫付时需要调整。
              “保存修改”不代表确认；待核对记录需点“确认并下一笔”才会移入已确认。
            </p>
            <label htmlFor="edit-inclusion">消费统计范围</label>
            <select
              id="edit-inclusion"
              value={draft.inclusion_status}
              onChange={(event) =>
                change(
                  "inclusion_status",
                  inclusionSchema.parse(event.target.value),
                )
              }
            >
              <option value="included">纳入统计（确认消费后生效）</option>
              <option value="excluded">排除统计，保留原始记录</option>
            </select>
            {draft.inclusion_status === "excluded" && (
              <>
                <label htmlFor="edit-exclusion">排除原因</label>
                <input
                  id="edit-exclusion"
                  maxLength={500}
                  value={draft.exclusion}
                  onChange={(event) => change("exclusion", event.target.value)}
                  placeholder="例如：替朋友垫付，非本人消费"
                />
              </>
            )}
            <label htmlFor="edit-notes">给这笔记录留个备注</label>
            <textarea
              id="edit-notes"
              maxLength={2000}
              value={draft.notes}
              onChange={(event) => change("notes", event.target.value)}
              placeholder="可以记录一次活动、一次相聚…"
            />
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="detail-actions">
              <button type="submit" className="secondary-button">
                {saving ? "保存中…" : "保存修改"}
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => void save(true)}
              >
                {confirmLabel}
                {confirmLabel === "确认并下一笔" ? " →" : ""}
              </button>
            </div>
            <p className="save-hint">
              确认后保护人工分类 · 所有修改自动留存历史
              <br />
              单条确认不代表跨平台关联已完成
            </p>
          </fieldset>
        </form>
        <div className="form-divider" />
        <details className="audit-details">
          <summary>
            原始来源 <span>{detail.sources.length} 条</span>
          </summary>
          <Sources items={detail.sources} />
        </details>
        <details className="audit-details">
          <summary>
            修改历史 <span>{detail.history.length} 条</span>
          </summary>
          <History items={detail.history} />
        </details>
      </div>
    </aside>
  );
}
