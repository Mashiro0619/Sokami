// Reusable sortable & filterable DataTable following shadcn/ui official Data Table pattern (@tanstack/react-table v9).

import { Button } from "@sokami/ui-desktop/components/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@sokami/ui-desktop/components/table";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  type Column,
  type ColumnDef,
  columnFilteringFeature,
  createFilteredRowModel,
  createSortedRowModel,
  filterFn_includesString,
  globalFilteringFeature,
  type RowData,
  rowSortingFeature,
  type SortingState,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ArrowUpDown, Search, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";

const dataTableFeatures = tableFeatures({
  rowSortingFeature,
  columnFilteringFeature,
  globalFilteringFeature,
  sortedRowModel: createSortedRowModel(),
  filteredRowModel: createFilteredRowModel(),
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    basic: sortFn_basic,
    datetime: sortFn_datetime,
    text: sortFn_text,
  },
  filterFns: {
    includesString: filterFn_includesString,
  },
});

export type DataTableFeatures = typeof dataTableFeatures;
export type DataTableColumn<TData extends RowData, TValue = unknown> = Column<DataTableFeatures, TData, TValue>;
export type DataTableColumnDef<TData extends RowData, TValue = unknown> = ColumnDef<DataTableFeatures, TData, TValue>;
export type { SortingState } from "@tanstack/react-table";

export interface DataTableColumnHeaderProps<TData extends RowData, TValue = unknown> {
  readonly column: DataTableColumn<TData, TValue>;
  readonly title: string;
  readonly className?: string;
}

/** Sortable column header button aligned to official shadcn DataTable conventions. */
export function DataTableColumnHeader<TData extends RowData, TValue = unknown>({
  column,
  title,
  className,
}: DataTableColumnHeaderProps<TData, TValue>) {
  if (!column.getCanSort()) {
    return <span className={cn("text-xs font-medium text-muted-foreground", className)}>{title}</span>;
  }
  const sorted = column.getIsSorted();
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className={cn("-ml-2 h-7 px-2 text-xs font-medium text-muted-foreground hover:text-foreground", className)}
      onClick={(event) => column.toggleSorting(undefined, event.shiftKey)}
    >
      <span>{title}</span>
      {sorted === "asc" ? (
        <ArrowUp className="size-3.5" aria-hidden="true" />
      ) : sorted === "desc" ? (
        <ArrowDown className="size-3.5" aria-hidden="true" />
      ) : (
        <ArrowUpDown className="size-3.5 opacity-60" aria-hidden="true" />
      )}
    </Button>
  );
}

export interface DataTableProps<TData extends RowData> {
  readonly columns: readonly DataTableColumnDef<TData, unknown>[];
  readonly data: readonly TData[];
  /** Omit `searchPlaceholder` to hide the global search filter input. */
  readonly searchPlaceholder?: string;
  readonly clearSearchLabel?: string;
  /** Custom global filter predicate; defaults to case-insensitive substring across accessor strings/numbers. */
  readonly filterFn?: (row: TData, query: string) => boolean;
  /** Optional trailing toolbar controls (e.g. facet pills or primary action). */
  readonly toolbarEnd?: ReactNode;
  /** Localized text or node displayed when `data` or filtered rows are empty. */
  readonly emptyContent: ReactNode;
  readonly initialSorting?: SortingState;
  readonly getRowId?: (row: TData, index: number) => string;
  readonly rowClassName?: (row: TData) => string | undefined;
  readonly className?: string;
  readonly tableClassName?: string;
  readonly ariaLabel?: string;
}

/** Official shadcn-style sortable & filterable table built on tree-shaken `@tanstack/react-table` v9 and `Table`. */
export function DataTable<TData extends RowData>({
  columns,
  data,
  searchPlaceholder,
  clearSearchLabel,
  filterFn,
  toolbarEnd,
  emptyContent,
  initialSorting = [],
  getRowId,
  rowClassName,
  className,
  tableClassName,
  ariaLabel,
}: DataTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [globalFilter, setGlobalFilter] = useState("");
  const needle = globalFilter.trim().toLowerCase();

  // Pre-filter when a custom predicate is provided so display-only tables (without accessors)
  // and reactive filter closures (e.g. asynchronously loaded lookup maps) always recompute.
  const tableData = useMemo(() => {
    if (filterFn === undefined || needle === "") return data as TData[];
    return data.filter((row) => filterFn(row, needle));
  }, [data, filterFn, needle]);

  const table = useTable<DataTableFeatures, TData, { sorting: SortingState; globalFilter: unknown }>(
    {
      features: dataTableFeatures,
      data: tableData,
      columns: columns as DataTableColumnDef<TData, unknown>[],
      state: { sorting, globalFilter: filterFn === undefined ? globalFilter : "" },
      onSortingChange: setSorting,
      onGlobalFilterChange: setGlobalFilter,
      ...(getRowId === undefined ? {} : { getRowId }),
      globalFilterFn: (row, columnId, rawValue) => {
        const query = String(rawValue ?? "")
          .trim()
          .toLowerCase();
        if (query === "") return true;
        const val = row.getValue(columnId);
        return (typeof val === "string" || typeof val === "number") && String(val).toLowerCase().includes(query);
      },
    },
    (state) => ({ sorting: state.sorting, globalFilter: state.globalFilter }),
  );

  const rows = table.getRowModel().rows;
  const leafColumnCount = Math.max(1, table.getAllLeafColumns().length);
  const showToolbar = searchPlaceholder !== undefined || toolbarEnd !== undefined;

  return (
    <div data-slot="data-table" className={cn("flex min-w-0 flex-col gap-2.5", className)}>
      {showToolbar ? (
        <div className="flex flex-wrap items-center gap-2">
          {searchPlaceholder !== undefined ? (
            <InputGroup className="min-w-44 flex-1 sm:max-w-xs">
              <InputGroupAddon align="inline-start">
                <Search className="size-3.5" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                value={globalFilter}
                onChange={(event) => setGlobalFilter(event.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
              />
              {globalFilter !== "" ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    type="button"
                    size="icon-xs"
                    aria-label={clearSearchLabel ?? "Clear search"}
                    onClick={() => setGlobalFilter("")}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          ) : null}
          {toolbarEnd === undefined ? null : (
            <div className="ms-auto flex flex-wrap items-center gap-1.5">{toolbarEnd}</div>
          )}
        </div>
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-border bg-card">
        <Table aria-label={ariaLabel} className={tableClassName}>
          <TableHeader className="bg-muted/40">
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id} className="hover:bg-transparent">
                {headerGroup.headers.map((header) => {
                  const canSort = !header.isPlaceholder && header.column.getCanSort();
                  const sorted = canSort ? header.column.getIsSorted() : false;
                  return (
                    <TableHead
                      key={header.id}
                      aria-sort={
                        canSort
                          ? sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : "none"
                          : undefined
                      }
                      className="h-9 px-3 text-xs"
                    >
                      {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.length > 0 ? (
              rows.map((row) => (
                <TableRow key={row.id} className={rowClassName?.(row.original)}>
                  {row.getAllCells().map((cell) => (
                    <TableCell key={cell.id} className="px-3 py-2 align-middle">
                      <table.FlexRender cell={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={leafColumnCount} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {emptyContent}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
