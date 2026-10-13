import { useContext, useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { money } from "../format";
import type { Category, CategorySpending } from "../models";
import { CategoryDialog } from "./CategoryDialog";
import { CategoryDeleteDialog } from "./CategoryDeleteDialog";
import { SpendingRecords } from "./SpendingOverview";
import { RouteContext } from "../routing";

export function CategoryManager({
  categories,
  token,
  revision,
  saving,
  selectedBill,
  onAdd,
  onChanged,
  onBusy,
  onSelectBill,
  onBeforeChange,
  onReady,
  onDialogDirty,
}: {
  categories: Category[];
  token: string;
  revision: number;
  saving: boolean;
  selectedBill: string | null;
  onAdd: (parent: string) => void;
  onChanged: (categories: Category[], notice: string) => void;
  onBusy: (busy: boolean) => void;
  onSelectBill: (id: string) => void;
  onBeforeChange: () => boolean;
  onReady?: (ready: boolean) => void;
  onDialogDirty?: (dirty: boolean) => void;
}) {
  const navigation = useContext(RouteContext);
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const selected = navigation ? navigation.route.categoryId : localSelected;
  const [data, setData] = useState<CategorySpending | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<Category | null>(null);
  const [deleting, setDeleting] = useState<Category | null>(null);
  useEffect(() => {
    setEditing(null);
    setDeleting(null);
  }, [navigation?.route]);
  const current = categories.find((item) => item.id === selected);
  const currentData = data?.category.id === current?.id ? data : null;
  useEffect(() => {
    if (!current) {
      setData(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError("");
    void api
      .categorySpending(current.id)
      .then((result) => {
        if (active) setData(result);
      })
      .catch((error) => {
        if (active) setError(errorMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [current, revision, refresh, categories]);
  useEffect(() => {
    onReady?.(
      !loading &&
        categories.length > 0 &&
        (!current || !!currentData || !!error),
    );
  }, [loading, current, currentData, error, categories, onReady]);

  function choose(id: string | null) {
    if (!onBeforeChange()) return;
    if (navigation)
      navigation.go({
        ...navigation.route,
        categoryId: id,
        billId: null,
        records: { page: 1, sort: "amount" },
      });
    else setLocalSelected(id);
    setData(null);
    setError("");
  }
  function actions(category: Category) {
    return (
      <div className="category-actions">
        <button
          className="quiet-button"
          disabled={saving}
          aria-label={`编辑${category.name}`}
          onClick={() => {
            if (onBeforeChange()) setEditing(category);
          }}
        >
          编辑
        </button>
        <button
          className="quiet-button category-delete"
          disabled={saving}
          aria-label={`删除${category.name}`}
          onClick={() => {
            if (onBeforeChange()) setDeleting(category);
          }}
        >
          删除
        </button>
      </div>
    );
  }
  return (
    <section id="categories-view">
      <div className="view-toolbar">
        <div>
          <h2>生活的分类，由你定义</h2>
          <p>点击大类或小类查看全部日期的已确认消费；支持编辑与删除。</p>
        </div>
        <button
          className="primary-button"
          disabled={saving || !token}
          onClick={() => onAdd("")}
        >
          ＋ 添加大类
        </button>
      </div>
      {selected && !current && categories.length > 0 && (
        <p role="alert" className="form-error">
          这个分类不存在或已被删除。请选择其他分类。
        </p>
      )}
      {current ? (
        <div className="category-browser">
          <div className="category-browser-heading">
            <div>
              <button
                className="quiet-button"
                disabled={saving}
                onClick={() => choose(null)}
              >
                ← 返回分类管理
              </button>
              <h2>
                {[current.parent_name, current.name]
                  .filter(Boolean)
                  .join(" / ")}
              </h2>
              <p>全部日期 · 已确认个人净消费</p>
            </div>
            <div className="category-browser-tools">
              {currentData && <strong>{money(currentData.total_cents)}</strong>}
              {actions(current)}
              <button
                className="quiet-button"
                disabled={saving || loading}
                onClick={() => {
                  if (onBeforeChange()) setRefresh((value) => value + 1);
                }}
              >
                ↻ 刷新分类消费
              </button>
            </div>
          </div>
          {!current.parent_id && (
            <div className="subcategory-filters">
              <span>包含全部小类</span>
              {categories
                .filter((item) => item.parent_id === current.id)
                .map((child) => (
                  <button
                    key={child.id}
                    disabled={saving}
                    onClick={() => choose(child.id)}
                  >
                    {child.name}
                  </button>
                ))}
              <button disabled={saving} onClick={() => onAdd(current.id)}>
                ＋ 添加小类
              </button>
            </div>
          )}
          {current.parent_id && (
            <button
              className="quiet-button"
              disabled={saving}
              onClick={() => choose(current.parent_id)}
            >
              查看所属大类的全部消费
            </button>
          )}
          {loading && (
            <p role="status" className="category-loading">
              正在读取消费…
            </p>
          )}
          {error ? (
            <p role="alert" className="form-error">
              {error}
              <button
                className="quiet-button"
                onClick={() => setRefresh((value) => value + 1)}
              >
                重试
              </button>
            </p>
          ) : (
            currentData && (
              <SpendingRecords
                key={current.id}
                defaultSort="amount"
                records={currentData.records}
                selected={selectedBill}
                disabled={saving || loading}
                onSelect={onSelectBill}
                emptyMessage="这个分类还没有已确认的净消费。"
              />
            )
          )}
        </div>
      ) : (
        <div className="category-grid">
          {categories
            .filter((item) => !item.parent_id)
            .map((root) => {
              const children = categories.filter(
                (item) => item.parent_id === root.id,
              );
              return (
                <article className="category-card" key={root.id}>
                  <div className="category-card-heading">
                    <h3>
                      <button
                        className="category-open"
                        disabled={saving}
                        aria-label={`查看${root.name}消费`}
                        onClick={() => choose(root.id)}
                      >
                        {root.name}
                      </button>
                    </h3>
                    {actions(root)}
                  </div>
                  <div className="category-children">
                    {children.length ? (
                      children.map((child) => (
                        <div className="category-child-group" key={child.id}>
                          <button
                            className="category-child"
                            disabled={saving}
                            aria-label={`查看${child.name}消费`}
                            onClick={() => choose(child.id)}
                          >
                            {child.name}
                          </button>
                          {actions(child)}
                        </div>
                      ))
                    ) : (
                      <p>还没有细分小类</p>
                    )}
                  </div>
                  <button
                    className="text-button"
                    disabled={saving}
                    onClick={() => onAdd(root.id)}
                  >
                    ＋ 添加小类
                  </button>
                </article>
              );
            })}
        </div>
      )}
      {editing && (
        <CategoryDialog
          key={editing.id}
          category={editing}
          onDirty={onDialogDirty}
          parent={editing.parent_id ?? ""}
          categories={categories}
          token={token}
          onBusy={onBusy}
          onClose={() => setEditing(null)}
          onCreated={(_, updated) => {
            onChanged(updated, "分类已更新，修改历史已保留。");
            setEditing(null);
          }}
        />
      )}
      {deleting && (
        <CategoryDeleteDialog
          key={deleting.id}
          category={deleting}
          categories={categories}
          token={token}
          onBusy={onBusy}
          onClose={() => setDeleting(null)}
          onDeleted={(updated) => {
            if (selected && !updated.some((item) => item.id === selected))
              navigation?.go(
                { ...navigation.route, categoryId: null, billId: null },
                { replace: true, bypassGuard: true },
              );
            onChanged(updated, "分类已删除，关联账单已迁移，审计历史保留。");
            setDeleting(null);
          }}
        />
      )}
    </section>
  );
}
