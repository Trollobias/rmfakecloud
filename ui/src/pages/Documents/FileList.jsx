import { Fragment, useMemo } from "react";
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  flexRender,
} from "@tanstack/react-table";
import { BsFolderPlus, BsTag } from "react-icons/bs";
import FileIcon from "./FileIcon";
import moment from "moment";
import styles from "./Documents.module.scss";

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export default function FileListViewer({
  listStyle,
  files = [],
  onSelect,
  selectedIds = [],
  onSelectItem,
  onToggleSelectAll,
  onEditTags,
  isTrash = false,
}) {
  const allSelected = files.length > 0 && files.every((f) => selectedIds.includes(f.id));

  const columns = useMemo(
    () => [
      {
        id: "select",
        header: () => (
          <div className={styles.checkboxCell}>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                className="form-check-input m-0"
                checked={allSelected}
                aria-label={allSelected ? "Deselect all items" : "Select all items"}
                onChange={() => onToggleSelectAll && onToggleSelectAll()}
                disabled={files.length === 0}
              />
            </label>
          </div>
        ),
        cell: ({ row }) => {
          const item = row.original;
          const checked = selectedIds.includes(item.id);
          return (
            <div className={styles.checkboxCell}>
              <label className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  className="form-check-input m-0"
                  checked={checked}
                  aria-label={`Select ${item.data.name}`}
                  onChange={() => onSelectItem && onSelectItem(item.id)}
                />
              </label>
            </div>
          );
        },
        enableSorting: false,
      },
      {
        accessorKey: "data.name",
        id: "name",
        header: "Name",
        cell: ({ row }) => {
          const item = row.original;
          const tags = Array.isArray(item.data.tags) ? item.data.tags : [];
          const sizeLabel = !item.isLeaf
            ? `${item.children?.length || 0} items`
            : formatBytes(item.data.size);
          return (
            <div className={styles.nameCol}>
              <div className="d-flex align-items-center gap-2">
                <button
                  type="button"
                  className={`${styles.nameTrigger} ${!item.isLeaf ? styles.isFolder : ""}`}
                  onClick={() => onSelect(item)}
                >
                  <FileIcon file={item.data} />
                  <span className="min-width-0 flex-grow-1" style={{ minWidth: 0 }}>
                    <span className={`${styles.nameText} d-block`}>
                      {item.data.name}
                    </span>
                    {tags.length > 0 && (
                      <span className={styles.docTagRow}>
                        {tags.map((tag) => (
                          <span key={tag} className={styles.docTagBadge}>
                            <BsTag size={11} aria-hidden="true" />
                            <span>{tag}</span>
                          </span>
                        ))}
                      </span>
                    )}
                    <span className={`${styles.compactMeta} tabular-nums`}>
                      {sizeLabel} · {moment(item.data.lastModified).format("L")}
                    </span>
                  </span>
                </button>
                {onEditTags && !isTrash && (
                  <button
                    type="button"
                    className={styles.rowTagBtn}
                    onClick={() => onEditTags(item)}
                    aria-label={`Edit tags for ${item.data.name}`}
                  >
                    <BsTag size={13} aria-hidden="true" />
                    <span className="d-none d-md-inline">
                      {tags.length > 0 ? "Edit" : "Tag"}
                    </span>
                  </button>
                )}
              </div>
            </div>
          );
        },
        sortingFn: (rowA, rowB) =>
          rowA.original.data.name.localeCompare(rowB.original.data.name),
      },
      {
        id: "metadata",
        header: "Size",
        accessorFn: (row) =>
          row.isLeaf ? row.data.size : row.children?.length || 0,
        cell: ({ row }) => (
          <div className={`${styles.sizeCol} tabular-nums`}>
            {!row.original.isLeaf
              ? `${row.original.children?.length || 0} items`
              : formatBytes(row.original.data.size)}
          </div>
        ),
        sortingFn: (rowA, rowB) => {
          const valA = rowA.original.isLeaf
            ? rowA.original.data.size
            : rowA.original.children?.length || 0;
          const valB = rowB.original.isLeaf
            ? rowB.original.data.size
            : rowB.original.children?.length || 0;
          return valA - valB;
        },
      },
      {
        accessorKey: "data.lastModified",
        id: "lastModified",
        header: "Last Modified",
        cell: ({ row }) => (
          <div className={`${styles.dateCol} tabular-nums`}>
            {moment(row.original.data.lastModified).format("L")}{" "}
            {moment(row.original.data.lastModified).format("LT")}
          </div>
        ),
        sortingFn: (rowA, rowB) =>
          new Date(rowA.original.data.lastModified).getTime() -
          new Date(rowB.original.data.lastModified).getTime(),
        sortDescFirst: true,
      },
    ],
    [allSelected, files.length, isTrash, onEditTags, onSelect, onSelectItem, onToggleSelectAll, selectedIds]
  );

  const table = useReactTable({
    data: files,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    enableSortingRemoval: false,
    initialState: {
      sorting: [{ id: "lastModified", desc: true }],
    },
  });

  if (!files || files.length === 0) {
    return (
      <div className="rm-empty-state">
        <BsFolderPlus size={28} aria-hidden="true" style={{ color: "var(--rm-text-muted)" }} />
        <h3>{isTrash ? "Trash is empty" : "No documents in this folder"}</h3>
        <p>
          {isTrash
            ? "Deleted files and folders appear here."
            : "Use Upload above to add PDF, EPUB, or .rmdoc files, or create a subfolder."}
        </p>
      </div>
    );
  }

  if (listStyle === "grid") {
    return (
      <div className={styles.fileGrid}>
        {files.map((item) => {
          const checked = selectedIds.includes(item.id);
          const tags = Array.isArray(item.data.tags) ? item.data.tags : [];
          return (
            <div
              key={item.id}
              className={`${styles.gridCard} ${checked ? styles.isRowSelected : ""}`}
            >
              <div className="d-flex align-items-center justify-content-between">
                <label className={styles.checkboxLabel} style={{ marginLeft: "-10px" }}>
                  <input
                    type="checkbox"
                    className="form-check-input m-0"
                    checked={checked}
                    aria-label={`Select ${item.data.name}`}
                    onChange={() => onSelectItem && onSelectItem(item.id)}
                  />
                </label>
                <div className="d-flex align-items-center gap-1">
                  {onEditTags && !isTrash && (
                    <button
                      type="button"
                      className={styles.rowTagBtn}
                      onClick={() => onEditTags(item)}
                      aria-label={`Edit tags for ${item.data.name}`}
                    >
                      <BsTag size={12} aria-hidden="true" />
                    </button>
                  )}
                  <span
                    className="tabular-nums"
                    style={{ fontSize: "0.75rem", color: "var(--rm-text-muted)" }}
                  >
                    {item.isLeaf
                      ? formatBytes(item.data.size)
                      : `${item.children?.length || 0} items`}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className={styles.gridCardBody}
                onClick={() => onSelect(item)}
              >
                <div className="d-flex align-items-center gap-2" style={{ fontSize: "1.25rem" }}>
                  <FileIcon file={item.data} />
                  <span
                    className={`text-truncate ${!item.isLeaf ? "fw-semibold" : ""}`}
                    style={{ fontSize: "0.9375rem" }}
                  >
                    {item.data.name}
                  </span>
                </div>
                {tags.length > 0 && (
                  <div className={styles.docTagRow}>
                    {tags.map((tag) => (
                      <span key={tag} className={styles.docTagBadge}>
                        <BsTag size={11} aria-hidden="true" />
                        <span>{tag}</span>
                      </span>
                    ))}
                  </div>
                )}
                <span
                  className="tabular-nums"
                  style={{ fontSize: "0.75rem", color: "var(--rm-text-muted)" }}
                >
                  {moment(item.data.lastModified).format("L")}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className={styles.fileTableWrap}>
      {table.getHeaderGroups().map((headerGroup) => (
        <div key={headerGroup.id} className={styles.fileHeaderRow}>
          {headerGroup.headers.map((header) => {
            const id = header.id;
            const colClass =
              id === "name"
                ? styles.nameCol
                : id === "metadata"
                  ? styles.sizeCol
                  : id === "lastModified"
                    ? styles.dateCol
                    : "";

            return (
              <div key={header.id} className={colClass}>
                {header.column.getCanSort() ? (
                  <button
                    type="button"
                    className={styles.sortBtn}
                    onClick={header.column.getToggleSortingHandler()}
                  >
                    <span>
                      {flexRender(
                        header.column.columnDef.header,
                        header.getContext()
                      )}
                    </span>
                    <span aria-hidden="true">
                      {header.column.getIsSorted() === "asc"
                        ? "↑"
                        : header.column.getIsSorted() === "desc"
                          ? "↓"
                          : "⇅"}
                    </span>
                  </button>
                ) : (
                  flexRender(
                    header.column.columnDef.header,
                    header.getContext()
                  )
                )}
              </div>
            );
          })}
        </div>
      ))}

      <div>
        {table.getRowModel().rows.map((row) => {
          const checked = selectedIds.includes(row.original.id);
          return (
            <div
              key={row.id}
              className={`${styles.fileRow} ${checked ? styles.isRowSelected : ""}`}
            >
              {row.getVisibleCells().map((cell) => (
                <Fragment key={cell.id}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </Fragment>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
