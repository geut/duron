import type { CellData, ColumnSort, Row, RowData, TableFeatures } from '@tanstack/react-table'

import type { DataTableConfig } from '@/config/data-table'
import type { DataTableFeatures } from '@/lib/data-table-features'
import type { FilterItemSchema } from '@/lib/parsers'

declare module '@tanstack/react-table' {
  // oxlint-disable-next-line no-unused-vars
  interface TableMeta<in out TFeatures extends TableFeatures, in out TData extends RowData> {
    queryKeys?: QueryKeys
  }

  // oxlint-disable-next-line no-unused-vars
  interface ColumnMeta<
    in out TFeatures extends TableFeatures,
    in out TData extends RowData,
    TValue extends CellData = CellData,
  > {
    label?: string
    placeholder?: string
    variant?: FilterVariant
    options?: Option[]
    range?: [number, number]
    unit?: string
    icon?: React.FC<React.SVGProps<SVGSVGElement>>
  }
}

export interface QueryKeys {
  page: string
  perPage: string
  sort: string
  filters: string
  joinOperator: string
}

export interface Option {
  label: string
  value: string
  count?: number
  icon?: React.FC<React.SVGProps<SVGSVGElement>>
}

export type FilterOperator = DataTableConfig['operators'][number]
export type FilterVariant = DataTableConfig['filterVariants'][number]
export type JoinOperator = DataTableConfig['joinOperators'][number]

export interface ExtendedColumnSort<TData> extends Omit<ColumnSort, 'id'> {
  id: Extract<keyof TData, string>
}

export interface ExtendedColumnFilter<TData> extends FilterItemSchema {
  id: Extract<keyof TData, string>
}

export interface DataTableRowAction<TData extends RowData> {
  row: Row<DataTableFeatures, TData>
  variant: 'update' | 'delete'
}
