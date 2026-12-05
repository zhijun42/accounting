import { z } from "zod";
import {
  annualSpendingSchema,
  categoriesSchema,
  categoriesWithUsageSchema,
  categoryDetailSchema,
  categorySpendingSchema,
  detailSchema,
  historySchema,
  listSchema,
  newCategorySchema,
  pageConfirmationSchema,
  sessionSchema,
  spendingSchema,
} from "./models";
import type { BillList, BillUpdate, Filters } from "./models";

export class APIError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "请求未完成，请重新加载检查。";
}

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  token?: string,
  payload?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(
      path,
      payload === undefined
        ? { cache: "no-store" }
        : {
            method: "POST",
            cache: "no-store",
            headers: {
              "Content-Type": "application/json",
              "X-Accounting-CSRF": token ?? "",
            },
            body: JSON.stringify(payload),
          },
    );
  } catch {
    throw new Error("无法连接本地服务。请检查服务是否仍在运行，再重试。");
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new APIError(
      "本地服务返回了无法识别的数据，请重新加载检查。",
      response.status,
    );
  }
  if (!response.ok) {
    const failure = z.object({ error: z.string() }).safeParse(data);
    throw new APIError(
      failure.success ? failure.data.error : "请求失败，请重新加载检查。",
      response.status,
    );
  }
  const result = schema.safeParse(data);
  if (!result.success)
    throw new Error(
      "接口数据与界面类型不一致。请重新加载检查服务版本和保存结果。",
    );
  return result.data;
}

export function dateRange(period: string): [string, string] {
  if (period === "all") return ["2026-01-01", "2026-12-31"];
  if (!/^(0[1-9]|1[0-2])$/.test(period)) throw new Error("支付月份不合法");
  const last = new Date(Date.UTC(2026, Number(period), 0)).getUTCDate();
  return [`2026-${period}-01`, `2026-${period}-${last}`];
}

function billQuery(filters: Filters) {
  const [start, end] = dateRange(filters.period);
  return new URLSearchParams({
    start,
    end,
    status: filters.status,
    provider: filters.provider,
    kind: filters.kind,
    category: filters.category,
    q: filters.q,
    page: String(filters.page),
  });
}

export const api = {
  updateSpendingFilter: (
    month: string,
    revision: number,
    excludedBillIds: string[],
    token: string,
  ) =>
    request("/api/spending-filter", spendingSchema, token, {
      month,
      revision,
      excluded_bill_ids: excludedBillIds,
    }),
  annualSpending: (year: string) =>
    request(
      "/api/spending?" + new URLSearchParams({ year }),
      annualSpendingSchema,
    ),
  spending: (month?: string) =>
    request(
      "/api/spending" + (month ? "?" + new URLSearchParams({ month }) : ""),
      spendingSchema,
    ),
  session: () => request("/api/session", sessionSchema),
  categories: () => request("/api/categories", categoriesSchema),
  categoriesForManagement: () =>
    request("/api/categories?usage=all", categoriesWithUsageSchema),
  history: (before?: number) =>
    request(
      "/api/history" +
        (before ? "?" + new URLSearchParams({ before: String(before) }) : ""),
      historySchema,
    ),
  detail: (id: string) =>
    request("/api/bills/" + encodeURIComponent(id), detailSchema),
  list: (filters: Filters) =>
    request("/api/bills?" + billQuery(filters), listSchema),
  confirmPage: (filters: Filters, items: BillList["items"], token: string) =>
    request(
      "/api/bills/confirm-page?" + billQuery(filters),
      pageConfirmationSchema,
      token,
      {
        items: items.map(({ id, revision, bulk_confirmable }) => ({
          id,
          revision,
          bulk_confirmable,
        })),
      },
    ),
  update: (id: string, payload: BillUpdate, token: string) =>
    request(
      "/api/bills/" + encodeURIComponent(id),
      detailSchema,
      token,
      payload,
    ),
  createCategory: (name: string, parent: string, token: string) =>
    request("/api/categories", newCategorySchema, token, {
      name,
      parent_id: parent || null,
    }),
  categoryDetail: (id: string) =>
    request("/api/categories/" + encodeURIComponent(id), categoryDetailSchema),
  categorySpending: (id: string) =>
    request(
      "/api/categories/" + encodeURIComponent(id) + "/spending",
      categorySpendingSchema,
    ),
  updateCategory: (
    id: string,
    name: string,
    parent: string,
    revision: number,
    token: string,
  ) =>
    request(
      "/api/categories/" + encodeURIComponent(id),
      newCategorySchema,
      token,
      {
        name,
        parent_id: parent || null,
        revision,
      },
    ),
  deleteCategory: (
    id: string,
    deleteToken: string,
    replacement: string,
    token: string,
  ) =>
    request(
      "/api/categories/" + encodeURIComponent(id) + "/delete",
      categoriesSchema,
      token,
      {
        delete_token: deleteToken,
        replacement_id: replacement || null,
      },
    ),
};
