import { fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { BillList } from "../components/BillList";
import { listFor } from "./fixtures";

function setup(overrides: Partial<ComponentProps<typeof BillList>> = {}) {
  const onFilter = vi.fn();
  render(
    <BillList
      list={{ ...listFor(), total: 501 }}
      filters={{
        status: "all",
        period: "scope",
        provider: "all",
        kind: "all",
        category: "all",
        q: "",
        page: 1,
      }}
      selected={null}
      loading={false}
      saving={false}
      error=""
      onFilter={onFilter}
      onSearch={vi.fn()}
      onSelect={vi.fn()}
      onRefresh={vi.fn()}
      {...overrides}
    />,
  );
  return onFilter;
}

it("keeps previous and next navigation without a jump button", () => {
  setup();
  expect(screen.queryByRole("button", { name: "跳转" })).toBeNull();
  expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "下一页" })).toBeEnabled();
});
it("keeps the merchant below each bill title", () => {
  setup();
  expect(screen.getByRole("row", { name: /虚构第二笔，/ })).toHaveTextContent(
    "2026/08/01 · 虚构商户",
  );
});

it.each(["", "0", "-1", "12", "1.5", "999999999999999999999"])(
  "rejects invalid page %j without dispatching a list request",
  (value) => {
    const onFilter = setup();
    const input = screen.getByRole("spinbutton", { name: "跳转页码" });
    fireEvent.change(input, { target: { value } });
    expect(input).toBeInvalid();
    fireEvent.submit(screen.getByRole("form", { name: "页码跳转" }));
    expect(onFilter).not.toHaveBeenCalled();
  },
);
it("accepts the last page but does not reload the current page", () => {
  const onFilter = setup();
  const form = screen.getByRole("form", { name: "页码跳转" });
  fireEvent.submit(form);
  expect(onFilter).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("spinbutton", { name: "跳转页码" }), {
    target: { value: "11" },
  });
  fireEvent.submit(form);
  expect(onFilter).toHaveBeenCalledWith(expect.objectContaining({ page: 11 }));
});
it.each([
  { loading: true },
  { saving: true },
  { list: listFor([]) },
  { list: listFor() },
])("disables page jumps while busy or without multiple pages (%j)", (props) => {
  const onFilter = setup(props);
  expect(screen.getByRole("spinbutton", { name: "跳转页码" })).toBeDisabled();
  fireEvent.submit(screen.getByRole("form", { name: "页码跳转" }));
  expect(onFilter).not.toHaveBeenCalled();
});
