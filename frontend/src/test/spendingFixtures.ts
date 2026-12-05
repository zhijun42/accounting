import type { AnnualSpending, Spending, SpendingRecord } from "../models";

export const spendingRecord: SpendingRecord = {
  id: "fictional-culture",
  description: "虚构秋日演出",
  counterparty: "虚构剧院",
  paid_at: "2026-08-01T04:00:00Z",
  effective_usage_date: "2026-09-11",
  amount_cents: 48800,
  personal_net_cents: 32800,
  category_id: "culture",
  category_name: "文化休闲",
  parent_category_name: null,
  root_category_id: "culture",
  root_category_name: "文化休闲",
  source_provider: "alipay",
  usage_date_source: "manual",
};

export function spendingFor(
  records: SpendingRecord[] = [spendingRecord],
  month = "2026-09",
): Spending {
  const days = new Date(
    Number(month.slice(0, 4)),
    Number(month.slice(5)),
    0,
  ).getDate();
  const ids = [...new Set(records.map((record) => record.root_category_id))];
  return {
    month,
    filter_revision: 0,
    excluded_records: [],
    unfiltered_total_cents: records.reduce(
      (sum, record) => sum + record.personal_net_cents,
      0,
    ),
    total_cents: records.reduce(
      (sum, record) => sum + record.personal_net_cents,
      0,
    ),
    bill_count: records.length,
    manual_date_count: records.filter(
      (record) => record.usage_date_source === "manual",
    ).length,
    payment_date_count: records.filter(
      (record) => record.usage_date_source === "payment_default",
    ).length,
    unconfirmed_count: 4,
    unallocated_refund_count: 0,
    days: Array.from({ length: days }, (_, index) => {
      const date = `${month}-${String(index + 1).padStart(2, "0")}`;
      const daily = records.filter(
        (record) => record.effective_usage_date === date,
      );
      return {
        date,
        amount_cents: daily.reduce(
          (sum, record) => sum + record.personal_net_cents,
          0,
        ),
        bill_count: daily.length,
      };
    }),
    categories: ids.map((id) => {
      const group = records.filter((record) => record.root_category_id === id);
      return {
        id,
        name: group[0]!.root_category_name,
        amount_cents: group.reduce(
          (sum, record) => sum + record.personal_net_cents,
          0,
        ),
        bill_count: group.length,
        children: [...new Set(group.map((record) => record.category_id))].map(
          (childId) => {
            const children = group.filter(
              (record) => record.category_id === childId,
            );
            return {
              id: childId!,
              name: children[0]!.parent_category_name
                ? children[0]!.category_name
                : "未细分小类",
              amount_cents: children.reduce(
                (sum, record) => sum + record.personal_net_cents,
                0,
              ),
              bill_count: children.length,
            };
          },
        ),
      };
    }),
    records,
  };
}

export function annualSpendingFor(
  records: SpendingRecord[] = [spendingRecord],
  year = "2026",
  availableYears = [year],
): AnnualSpending {
  const {
    month: _month,
    days: _days,
    filter_revision: _revision,
    excluded_records: _excluded,
    unfiltered_total_cents: _unfiltered,
    ...summary
  } = spendingFor(records);
  return {
    ...summary,
    year,
    available_years: availableYears,
    months: Array.from({ length: 12 }, (_, index) => {
      const month = `${year}-${String(index + 1).padStart(2, "0")}`;
      const monthly = records.filter((record) =>
        record.effective_usage_date.startsWith(month),
      );
      return {
        month,
        amount_cents: monthly.reduce(
          (sum, record) => sum + record.personal_net_cents,
          0,
        ),
        bill_count: monthly.length,
      };
    }),
  };
}
