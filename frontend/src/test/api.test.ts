import { expect, it, vi } from "vitest";
import { api, APIError } from "../api";
import { bill, categories, detailFor, listFor } from "./fixtures";
import { annualSpendingFor, spendingFor } from "./spendingFixtures";

it("saves a versioned monthly list with CSRF protection and validates the response", async () => {
  const data = spendingFor();
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(data)));
  vi.stubGlobal("fetch", fetch);
  expect(
    await api.updateSpendingFilter("2026-09", 2, ["fictional-id"], "token"),
  ).toEqual(data);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/spending-filter");
  const options = fetch.mock.calls[0]?.[1];
  expect(options.method).toBe("POST");
  expect(options.headers["X-Accounting-CSRF"]).toBe("token");
  expect(JSON.parse(options.body)).toEqual({
    month: "2026-09",
    revision: 2,
    excluded_bill_ids: ["fictional-id"],
  });
  fetch.mockResolvedValue(
    new Response(JSON.stringify({ ...data, filter_revision: -1 })),
  );
  await expect(
    api.updateSpendingFilter("2026-09", 2, [], "token"),
  ).rejects.toThrow("接口数据与界面类型不一致");
});

it("requests a usage-date spending month and validates money and date provenance", async () => {
  const data = spendingFor();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(data)))
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ...data, total_cents: Number.MAX_SAFE_INTEGER + 1 }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ...data,
          records: [{ ...data.records[0], usage_date_source: "guessed" }],
        }),
      ),
    );
  vi.stubGlobal("fetch", fetch);
  expect(await api.spending("2026-09")).toEqual(data);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/spending?month=2026-09");
  await expect(api.spending()).rejects.toThrow("接口数据与界面类型不一致");
  await expect(api.spending()).rejects.toThrow("接口数据与界面类型不一致");
});

it("requests an annual total and validates its years and integer amounts", async () => {
  const data = annualSpendingFor();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(data)))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ ...data, available_years: [2026] })),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ ...data, total_cents: 1.5 })),
    );
  vi.stubGlobal("fetch", fetch);
  expect(await api.annualSpending("2026")).toEqual(data);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/spending?year=2026");
  await expect(api.annualSpending("2026")).rejects.toThrow(
    "接口数据与界面类型不一致",
  );
  await expect(api.annualSpending("2026")).rejects.toThrow(
    "接口数据与界面类型不一致",
  );
});

it("rejects successful HTTP responses that do not satisfy runtime types", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ csrf_token: 123, database: "fictional.sqlite3" }),
        ),
      ),
  );
  await expect(api.session()).rejects.toThrow("接口数据与界面类型不一致");
});
it("sends the explicit AI pending filter and validates AI review booleans", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(listFor())))
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ...detailFor(),
          bill: { ...bill, ai_reviewed: "yes" },
        }),
      ),
    );
  vi.stubGlobal("fetch", fetch);
  await api.list({
    status: "ai_reviewed_pending",
    period: "all",
    provider: "all",
    kind: "all",
    category: "unclassified",
    q: "",
    page: 1,
  });
  expect(String(fetch.mock.calls[0]?.[0])).toContain(
    "status=ai_reviewed_pending",
  );
  expect(String(fetch.mock.calls[0]?.[0])).toContain("category=unclassified");
  await expect(api.detail(bill.id)).rejects.toThrow("接口数据与界面类型不一致");
});
it("rejects unsafe integer amounts instead of trusting JSON", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify(
            detailFor({ ...bill, amount_cents: Number.MAX_SAFE_INTEGER + 1 }),
          ),
        ),
      ),
  );
  await expect(api.detail(bill.id)).rejects.toThrow("接口数据与界面类型不一致");
});
it("includes the write token, revision and explicit confirmation flag", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify(detailFor())));
  vi.stubGlobal("fetch", fetch);
  const payload = {
    revision: 1,
    description: "虚构修改后标题",
    kind: bill.kind,
    direction: bill.direction,
    payment_status: bill.payment_status,
    category_id: null,
    personal_base_cents: null,
    usage_date: null,
    notes: "虚构备注",
    inclusion_status: bill.inclusion_status,
    exclusion_reason: null,
    confirm: false,
  };
  await api.update(bill.id, payload, "fictional-token");
  expect(fetch).toHaveBeenCalledWith(
    "/api/bills/fictional-first",
    expect.objectContaining({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Accounting-CSRF": "fictional-token",
      },
      body: JSON.stringify(payload),
    }),
  );
});
it("preserves server conflict status for the review UI", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: "记录已更新" }), { status: 409 }),
      ),
  );
  await expect(api.detail(bill.id)).rejects.toEqual(
    new APIError("记录已更新", 409),
  );
});
it("explains unavailable local service and malformed JSON", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("network"))
    .mockResolvedValueOnce(new Response("<html>not JSON</html>"));
  vi.stubGlobal("fetch", fetch);
  await expect(api.session()).rejects.toThrow("无法连接本地服务");
  await expect(api.session()).rejects.toThrow("无法识别的数据");
});

it("uses typed category endpoints and explicit revision and deletion preview tokens", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          category: categories[0],
          records: [],
          total_cents: 0,
        }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          category: categories[0],
          bill_count: 0,
          archived_bill_count: 0,
          child_count: 0,
          delete_token: "a".repeat(64),
        }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "culture", categories })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ categories })));
  vi.stubGlobal("fetch", fetch);
  await api.categorySpending("culture");
  await api.categoryDetail("culture");
  await api.updateCategory("culture", "文艺", "", 1, "token");
  await api.deleteCategory("culture", "a".repeat(64), "sport", "token");
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/categories/culture/spending");
  expect(fetch.mock.calls[1]?.[0]).toBe("/api/categories/culture");
  expect(fetch.mock.calls[2]?.[1]).toMatchObject({
    method: "POST",
    body: JSON.stringify({ name: "文艺", parent_id: null, revision: 1 }),
  });
  expect(fetch.mock.calls[3]?.[1]).toMatchObject({
    method: "POST",
    body: JSON.stringify({
      delete_token: "a".repeat(64),
      replacement_id: "sport",
    }),
  });
});
