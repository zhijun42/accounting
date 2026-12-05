import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { MonthlySpendingFilter } from "../components/MonthlySpendingFilter";
import { SpendingOverview } from "../components/SpendingOverview";
import { TestApp } from "./renderApp";
import { categories, listFor } from "./fixtures";
import {
  annualSpendingFor,
  spendingFor,
  spendingRecord,
} from "./spendingFixtures";

const rent = {
  ...spendingRecord,
  id: "fictional-rent",
  description: "虚构房租",
  counterparty: "虚构房东",
  personal_net_cents: 180000,
};
const full = spendingFor([spendingRecord, rent]);
const filtered = {
  ...spendingFor([spendingRecord]),
  excluded_records: [rent],
  unfiltered_total_cents: full.total_cents,
  filter_revision: 1,
};

it("lists exact monthly bills by net amount and saves the explicit selection", async () => {
  const user = userEvent.setup();
  const save = vi
    .spyOn(api, "updateSpendingFilter")
    .mockResolvedValue(filtered);
  const onSaved = vi.fn();
  const onDirty = vi.fn();
  const onBusy = vi.fn();
  render(
    <MonthlySpendingFilter
      data={full}
      token="fictional-token"
      onClose={vi.fn()}
      onSaved={onSaved}
      onDirty={onDirty}
      onBusy={onBusy}
    />,
  );
  const checks = screen.getAllByRole("checkbox");
  expect(checks[0]).toHaveAccessibleName("排除虚构房租，¥1,800.00");
  await user.click(checks[0]!);
  await user.type(screen.getByRole("searchbox"), "剧院");
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  expect(screen.getByText("已选 1 笔 · ¥1,800.00")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "保存排除清单" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(filtered));
  expect(save).toHaveBeenCalledWith("2026-09", 0, [rent.id], "fictional-token");
  expect(onDirty).toHaveBeenCalledWith(true);
  expect(onBusy.mock.calls).toEqual([[true], [false]]);
});

it("preselects a persisted list and can clear it without changing any bill", async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, "updateSpendingFilter").mockResolvedValue(full);
  render(
    <MonthlySpendingFilter
      data={filtered}
      token="token"
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  expect(screen.getByRole("checkbox", { name: /排除虚构房租/ })).toBeChecked();
  await user.click(screen.getByRole("button", { name: "清空选择" }));
  expect(screen.getByText("已选 0 笔 · ¥0.00")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "保存排除清单" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith("2026-09", 1, [], "token"),
  );
});

it("keeps an unsaved selection on server failure and protects cancellation", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "updateSpendingFilter").mockRejectedValue(
    new Error("版本已变更，请刷新"),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const onClose = vi.fn();
  render(
    <MonthlySpendingFilter
      data={full}
      token="token"
      onClose={onClose}
      onSaved={vi.fn()}
    />,
  );
  const checkbox = screen.getByRole("checkbox", { name: /排除虚构房租/ });
  await user.click(checkbox);
  await user.click(screen.getByRole("button", { name: "保存排除清单" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "版本已变更，请刷新",
  );
  expect(checkbox).toBeChecked();
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(confirm).toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("prevents duplicate saves and cancellation while saving", async () => {
  const user = userEvent.setup();
  let finish!: (value: typeof full) => void;
  const save = vi.spyOn(api, "updateSpendingFilter").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const onSaved = vi.fn();
  render(
    <MonthlySpendingFilter
      data={full}
      token="token"
      onClose={vi.fn()}
      onSaved={onSaved}
    />,
  );
  await user.click(screen.getByRole("checkbox", { name: /排除虚构房租/ }));
  await user.click(screen.getByRole("button", { name: "保存排除清单" }));
  expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
  expect(screen.getByRole("searchbox")).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "正在保存…" }));
  expect(save).toHaveBeenCalledOnce();
  finish(filtered);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(filtered));
});

it("updates the monthly header, calendar and categories together after saving", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "spending").mockResolvedValue(full);
  vi.spyOn(api, "updateSpendingFilter").mockResolvedValue(filtered);
  const onSelect = vi.fn();
  render(
    <SpendingOverview
      revision={0}
      saving={false}
      selected={null}
      token="token"
      onSelect={onSelect}
      onBeforeMonthChange={() => true}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "排除支出" }));
  const dialog = screen.getByRole("dialog");
  await user.click(
    within(dialog).getByRole("checkbox", { name: /排除虚构房租/ }),
  );
  await user.click(
    within(dialog).getByRole("button", { name: "保存排除清单" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByLabelText("本月总消费")).toHaveTextContent("¥328.00");
  expect(
    screen.getByRole("button", { name: "2026-09-11，消费¥328.00，1笔" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("note", { name: "月度排除摘要" })).toHaveTextContent(
    "已按本月清单排除 1 笔",
  );
  await user.click(screen.getByRole("button", { name: /^文化休闲，/ }));
  expect(screen.queryByRole("row", { name: /虚构房租/ })).toBeNull();
  expect(screen.getByRole("row", { name: /虚构秋日演出/ })).toBeInTheDocument();
  expect(onSelect).not.toHaveBeenCalled();
});

it("loads saved selections again and never offers monthly filtering in the annual view", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "session").mockResolvedValue({
    csrf_token: "token",
    database: "fictional.sqlite3",
  });
  vi.spyOn(api, "categories").mockResolvedValue({ categories });
  vi.spyOn(api, "list").mockResolvedValue(listFor());
  vi.spyOn(api, "spending").mockResolvedValue(filtered);
  vi.spyOn(api, "annualSpending").mockResolvedValue(
    annualSpendingFor([spendingRecord, rent]),
  );
  render(<TestApp />);
  await user.click(
    await screen.findByRole("button", { name: "排除支出（1）" }),
  );
  expect(screen.getByRole("checkbox", { name: /排除虚构房租/ })).toBeChecked();
  await user.click(screen.getByRole("button", { name: "取消" }));
  await user.click(screen.getByRole("button", { name: "年度消费" }));
  expect(await screen.findByLabelText("本年总消费")).toHaveTextContent(
    "¥2,128.00",
  );
  expect(screen.queryByRole("button", { name: /排除支出/ })).toBeNull();
  expect(screen.queryByRole("note", { name: "月度排除摘要" })).toBeNull();
});
