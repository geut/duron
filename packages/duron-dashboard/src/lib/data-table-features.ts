import {
  columnFacetingFeature,
  columnFilteringFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  createFacetedMinMaxValues,
  createFacetedRowModel,
  createFacetedUniqueValues,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  filterFn_arrIncludes,
  filterFn_equals,
  filterFn_includesString,
  filterFn_inDateRange,
  filterFn_inNumberRange,
  filterFn_weakEquals,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  tableFeatures,
} from '@tanstack/react-table'

/**
 * TanStack Table v9 features used by the dashboard data tables.
 *
 * The table runs with manual pagination, sorting and filtering (the server does that work),
 * so the filtered, sorted and paginated row models pass rows through unchanged. They are
 * registered to keep the v8 setup, where the faceted row models read the filtered one.
 *
 * filterFns holds the built-ins that a column's 'auto' filter resolves to. Nothing filters on
 * the client, but setColumnFilters/setFilterValue ask the resolved function's autoRemove hook
 * whether a value clears the filter (v8 always had these built-ins; without them v9 warns and
 * only removes undefined or empty strings). No sort functions are needed: sorting is manual.
 *
 * columnOrderingFeature provides column.getIsFirstColumn/getIsLastColumn (pinning styles).
 */
export const dataTableFeatures = tableFeatures({
  columnFilteringFeature,
  columnFacetingFeature,
  rowSortingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  columnVisibilityFeature,
  columnOrderingFeature,
  columnPinningFeature,
  columnSizingFeature,
  columnResizingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  facetedRowModel: createFacetedRowModel(),
  facetedUniqueValues: createFacetedUniqueValues(),
  facetedMinMaxValues: createFacetedMinMaxValues(),
  filterFns: {
    includesString: filterFn_includesString,
    inNumberRange: filterFn_inNumberRange,
    equals: filterFn_equals,
    arrIncludes: filterFn_arrIncludes,
    inDateRange: filterFn_inDateRange,
    weakEquals: filterFn_weakEquals,
  },
})

export type DataTableFeatures = typeof dataTableFeatures
