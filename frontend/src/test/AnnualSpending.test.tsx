import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { api } from "../api";
import type { AnnualSpending } from "../models";
import { bill, categories, detailFor, listFor } from "./fixtures";
import {
  annualSpendingFor,
  spendingFor,
  spendingRecord,
} from "./spendingFixtures";

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "fictional-token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockResolvedValue(listFor());
  vi.spyOn(api, "detail").mockResolvedValue(
    detailFor({
      ...bill,
      id: spendingRecord.id,
      kind: "expense",
      category_id: "culture",
      review_status: "user_confirmed",
      personal_base_cents: 1200,
    }),
  );
  vi.spyOn(api, "spending").mockResolvedValue(spendingFor());
  vi.spyOn(api, "annualSpending").mockResolvedValue(annualSpendingFor());
});

let entry = 0;
function open(path = "/overview?year=2026") {
  const router = createMemoryRouter([{ path: "*", element: <App /> }], {
    initialEntries: [
      {
        pathname: path.split("?")[0]!,
        search: "?" + (path.split("?")[1] ?? ""),
        key: `annual-test-${++entry}`,
      },
    ],
  });
  render(<RouterProvider router={router} />);
  return router;
}

it("shows the annual total, all twelve months and expandable categories sorted by amount", async () => {
  const user = userEvent.setup();
  vi.mocked(api.annualSpending).mockResolvedValue(
    annualSpendingFor([
      spendingRecord,
      {
        ...spendingRecord,
        id: "january",
        description: "虚构一月活动",
        effective_usage_date: "2026-01-02",
        personal_net_cents: 1000,
      },
    ]),
  );
  open();
  expect(await screen.findByLabelText("本年总消费")).toHaveTextContent(
    "¥338.00",
  );
  const months = screen.getByRole("region", { name: "每月消费" });
  expect(
    within(months).getAllByRole("button", { name: /查看月度消费$/ }),
  ).toHaveLength(12);
  expect(
    within(months).getByRole("button", { name: /2026-01，消费¥10.00，1笔/ }),
  ).toBeInTheDocument();
  expect(
    within(months).getByRole("button", { name: /2026-12，消费¥0.00，0笔/ }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "每日消费" })).toBeNull();
  expect(screen.getByRole("note")).toHaveTextContent("当前不是完整年账单");
  expect(
    within(months).getByRole("group", {
      name: "本年各消费类别金额占比",
    }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /^文化休闲，/ }));
  expect(screen.getByLabelText("消费明细排序")).toHaveValue("amount");
  const rows = screen.getAllByRole("row");
  expect(rows[1]).toHaveTextContent("虚构秋日演出");
  expect(rows[2]).toHaveTextContent("虚构一月活动");
  expect(rows[1]).toHaveTextContent("虚构剧院");
  expect(
    screen.getByRole("columnheader", { name: "支付渠道" }),
  ).toBeInTheDocument();
});

it("selects a future data year, resets category pagination and shows an empty annual view", async () => {
  const user = userEvent.setup();
  vi.mocked(api.annualSpending).mockImplementation(async (year) =>
    annualSpendingFor(
      year === "2026"
        ? Array.from({ length: 51 }, (_, i) => ({
            ...spendingRecord,
            id: `record-${i}`,
          }))
        : [],
      year,
      ["2027", "2026"],
    ),
  );
  const router = open("/overview?year=2026&category=culture&page=2");
  await screen.findByLabelText("消费明细页码");
  expect(screen.getByLabelText("消费明细页码")).toHaveValue("2");
  await user.selectOptions(screen.getByLabelText("消费年份"), "2027");
  await waitFor(() =>
    expect(screen.getByLabelText("本年总消费")).toHaveTextContent("¥0.00"),
  );
  expect(api.annualSpending).toHaveBeenLastCalledWith("2027");
  expect(router.state.location.search).toBe("?year=2027");
  expect(screen.queryByLabelText("消费明细页码")).toBeNull();
  expect(screen.getByText("本年暂没有已确认的有效消费。")).toBeInTheDocument();
});

it("protects a bill draft when changing the year or returning to monthly spending", async () => {
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  vi.mocked(api.annualSpending).mockResolvedValue(
    annualSpendingFor([spendingRecord], "2026", ["2027", "2026"]),
  );
  const router = open("/overview?year=2026&category=culture");
  await user.click(await screen.findByRole("row", { name: /虚构秋日演出/ }));
  await user.type(
    await screen.findByLabelText("给这笔记录留个备注"),
    "保留年度核对草稿",
  );
  const before = router.state.location.search;
  await user.selectOptions(screen.getByLabelText("消费年份"), "2027");
  await user.click(screen.getByRole("button", { name: "月度消费" }));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText("消费年份")).toHaveValue("2026");
  expect(screen.getByLabelText("给这笔记录留个备注")).toHaveValue(
    "保留年度核对草稿",
  );
  expect(router.state.location.search).toBe(before);
  expect(api.annualSpending).toHaveBeenCalledTimes(1);
});

it("refreshes annual totals and closes the editor after a successful save", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "update").mockImplementation(async () => {
    vi.mocked(api.annualSpending).mockResolvedValue(
      annualSpendingFor([{ ...spendingRecord, personal_net_cents: 10000 }]),
    );
    return detailFor({ ...bill, id: spendingRecord.id, revision: 2 });
  });
  open("/overview?year=2026&category=culture");
  await user.click(await screen.findByRole("row", { name: /虚构秋日演出/ }));
  const share = await screen.findByLabelText("本人承担（元）");
  await user.clear(share);
  await user.type(share, "100");
  await user.click(screen.getByRole("button", { name: "保存修改" }));
  await waitFor(() =>
    expect(screen.getByLabelText("本年总消费")).toHaveTextContent("¥100.00"),
  );
  expect(screen.queryByRole("complementary", { name: "逐笔核对" })).toBeNull();
  expect(api.annualSpending).toHaveBeenLastCalledWith("2026");
});

it("does not display old annual totals on failure and supports retry", async () => {
  const user = userEvent.setup();
  vi.mocked(api.annualSpending).mockRejectedValueOnce(
    new Error("虚构年度读取失败"),
  );
  open();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "虚构年度读取失败",
  );
  expect(screen.queryByLabelText("本年总消费")).toBeNull();
  await user.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByLabelText("本年总消费")).toHaveTextContent(
    "¥328.00",
  );
});

it("cancels a late year response and leaves the restored year usable", async () => {
  const user = userEvent.setup();
  let finish!: (result: AnnualSpending) => void;
  vi.mocked(api.annualSpending)
    .mockResolvedValueOnce(
      annualSpendingFor([spendingRecord], "2026", ["2027", "2026"]),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  open();
  await screen.findByLabelText("本年总消费");
  await user.selectOptions(screen.getByLabelText("消费年份"), "2027");
  expect(screen.queryByLabelText("本年总消费")).toBeNull();
  await user.selectOptions(screen.getByLabelText("消费年份"), "2026");
  expect(await screen.findByLabelText("本年总消费")).toHaveTextContent(
    "¥328.00",
  );
  await act(async () => {
    finish(annualSpendingFor([], "2027", ["2027", "2026"]));
  });
  expect(screen.getByLabelText("本年总消费")).toHaveTextContent("¥328.00");
  expect(screen.getByRole("button", { name: /^文化休闲，/ })).toBeEnabled();
});

it("uses the loaded default month's year instead of hard-coding 2026", async () => {
  const user = userEvent.setup();
  vi.mocked(api.spending).mockResolvedValue(spendingFor([], "2027-02"));
  vi.mocked(api.annualSpending).mockResolvedValue(
    annualSpendingFor([], "2027"),
  );
  const router = open("/overview");
  await screen.findByLabelText("本月总消费");
  await user.click(screen.getByRole("button", { name: "年度消费" }));
  await screen.findByLabelText("本年总消费");
  expect(router.state.location.search).toBe("?year=2027");
  expect(api.annualSpending).toHaveBeenCalledWith("2027");
});
