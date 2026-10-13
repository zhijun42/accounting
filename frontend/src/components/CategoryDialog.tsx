import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type { Category } from "../models";

type Props = {
  categories: Category[];
  parent: string;
  token: string;
  onClose: () => void;
  onCreated: (id: string, categories: Category[]) => void;
  onBusy: (busy: boolean) => void;
  category?: Category;
  onDirty?: ((dirty: boolean) => void) | undefined;
};

export function CategoryDialog({
  categories,
  parent,
  token,
  onClose,
  onCreated,
  onBusy,
  category,
  onDirty,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(category?.name ?? "");
  const [root, setRoot] = useState(parent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = useRef(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  function cancel() {
    if (
      !busy &&
      (!changed.current || window.confirm("分类还有未保存的修改。放弃修改吗？"))
    )
      onClose();
  }
  return (
    <dialog
      ref={dialog}
      aria-labelledby="category-title"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          onBusy(true);
          setError("");
          const save = category
            ? api.updateCategory(
                category.id,
                name.trim(),
                root,
                category.revision,
                token,
              )
            : api.createCategory(name.trim(), root, token);
          void save
            .then((result) => onCreated(result.id, result.categories))
            .catch((error) => setError(errorMessage(error)))
            .finally(() => {
              setBusy(false);
              onBusy(false);
            });
        }}
      >
        <div className="dialog-heading">
          <div className="eyebrow">MAKE IT YOURS</div>
          <h2 id="category-title">
            {category ? "编辑生活分类" : "添加一个生活分类"}
          </h2>
          <p>
            {category
              ? "修改名称不会丢失账单；小类可调整所属大类。"
              : "可以是新的大类，也可以更具体一点。"}
          </p>
        </div>
        <fieldset disabled={busy}>
          <label htmlFor="category-parent">所属大类</label>
          <select
            id="category-parent"
            value={root}
            disabled={category?.parent_id === null}
            onChange={(event) => {
              setRoot(event.target.value);
              changed.current = true;
              onDirty?.(true);
            }}
          >
            {!category?.parent_id && (
              <option value="">新的大类（无上级）</option>
            )}
            {categories
              .filter((item) => !item.parent_id)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
          </select>
          <label htmlFor="category-name">分类名称</label>
          <input
            id="category-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              changed.current = true;
              onDirty?.(true);
            }}
            required
            maxLength={40}
            placeholder="例如：攀岩、游泳、音乐剧"
            autoComplete="off"
            autoFocus
          />
          <p className="field-help">
            不设置“其他”；不确定的消费可以先留待核对。
          </p>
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
              {busy ? "正在保存…" : category ? "保存分类" : "添加分类"}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}
