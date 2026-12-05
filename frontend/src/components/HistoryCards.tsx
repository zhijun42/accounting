import type { HistoryEntry } from "../models";
import { AuditChanges, AuditMeta, History } from "./shared";

function titleFor(item: HistoryEntry) {
  const snapshot = item.after ?? item.before;
  const recordedTitle =
    item.entity_table === "bills" ? snapshot?.description : snapshot?.name;
  if (
    typeof recordedTitle === "string" &&
    recordedTitle.trim() &&
    recordedTitle !== "/"
  )
    return recordedTitle;
  return item.bill_title || (item.bill_id ? "账单记录" : item.reason);
}

export function HistoryCards({
  items,
  disabled,
  onOpen,
}: {
  items: HistoryEntry[];
  disabled: boolean;
  onOpen: (billId: string) => void;
}) {
  if (!items.length) return <History items={items} />;
  return (
    <ol className="history-cards" aria-label="修改记录列表">
      {items.map((item) => {
        const { bill_id: billId } = item;
        const title = titleFor(item);
        const content = (
          <>
            <span className="history-card-header">
              <AuditMeta item={item} />
              {billId && item.can_open_bill && (
                <span className="history-card-open" aria-hidden="true">
                  查看账单 ›
                </span>
              )}
            </span>
            <strong className="history-card-title">{title}</strong>
            {title !== item.reason && (
              <span className="audit-reason">{item.reason}</span>
            )}
            <AuditChanges item={item} />
            {billId && !item.can_open_bill && (
              <span className="history-card-unavailable">
                此账单当前不可打开
              </span>
            )}
          </>
        );
        return (
          <li key={item.id}>
            {billId && item.can_open_bill ? (
              <button
                type="button"
                className="history-card"
                aria-label={`查看账单：${title}`}
                disabled={disabled}
                onClick={() => onOpen(billId)}
              >
                {content}
              </button>
            ) : (
              <article className="history-card">{content}</article>
            )}
          </li>
        );
      })}
    </ol>
  );
}
