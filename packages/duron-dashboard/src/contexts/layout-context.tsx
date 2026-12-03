'use client'

import type { ColumnSizingState, ColumnVisibilityState } from '@tanstack/react-table'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react'

type StepViewType = 'list' | 'timeline'

interface DesktopLayout {
  /** Horizontal panel sizes: [details, steps] as percentages (bottom row) */
  horizontalSizes: number[]
  /** Vertical panel sizes: [jobs, bottom] as percentages */
  verticalSizes: number[]
}

interface MobileLayout {
  /** Vertical panel sizes: [jobs, details, steps] as percentages */
  verticalSizes: number[]
}

interface JobsTableConfig {
  /** Column visibility state */
  columnVisibility: ColumnVisibilityState
  /** Column sizing state */
  columnSizing: ColumnSizingState
}

interface LayoutConfig {
  /** Step view type: 'list' or 'timeline' */
  stepViewType: StepViewType
  /** Desktop layout configuration */
  desktop: DesktopLayout
  /** Mobile layout configuration */
  mobile: MobileLayout
  /** Jobs table configuration */
  jobsTable: JobsTableConfig
}

interface LayoutContextValue {
  config: LayoutConfig
  setStepViewType: (type: StepViewType) => void
  setDesktopHorizontalSizes: (sizes: number[]) => void
  setDesktopVerticalSizes: (sizes: number[]) => void
  setMobileVerticalSizes: (sizes: number[]) => void
  setJobsTableColumnVisibility: (visibility: ColumnVisibilityState) => void
  setJobsTableColumnSizing: (sizing: ColumnSizingState) => void
}

const STORAGE_KEY = 'duron-layout-config'

/** Default column visibility for the jobs table */
const DEFAULT_JOBS_TABLE_COLUMN_VISIBILITY: ColumnVisibilityState = {
  'Client ID': false,
}

/** Default column sizing for the jobs table (empty = use column defaults) */
const DEFAULT_JOBS_TABLE_COLUMN_SIZING: ColumnSizingState = {}

const DEFAULT_CONFIG: LayoutConfig = {
  stepViewType: 'list',
  desktop: {
    horizontalSizes: [30, 70], // [details, steps] - details takes 30% by default
    verticalSizes: [50, 50], // [jobs, bottom]
  },
  mobile: {
    verticalSizes: [33, 33, 34],
  },
  jobsTable: {
    columnVisibility: DEFAULT_JOBS_TABLE_COLUMN_VISIBILITY,
    columnSizing: DEFAULT_JOBS_TABLE_COLUMN_SIZING,
  },
}

const LayoutContext = createContext<LayoutContextValue | null>(null)

function loadConfig(): LayoutConfig {
  if (typeof window === 'undefined') {
    return DEFAULT_CONFIG
  }

  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) {
      const parsed = JSON.parse(stored)

      // Handle migration from old format (horizontalSizes/verticalSizes at root)
      const desktop: DesktopLayout = parsed.desktop ?? {
        horizontalSizes: parsed.horizontalSizes ?? DEFAULT_CONFIG.desktop.horizontalSizes,
        verticalSizes: parsed.verticalSizes ?? DEFAULT_CONFIG.desktop.verticalSizes,
      }

      const mobile: MobileLayout = parsed.mobile ?? {
        verticalSizes: DEFAULT_CONFIG.mobile.verticalSizes,
      }

      // Handle backward compatibility for jobsTable (new field)
      const jobsTable: Partial<JobsTableConfig> = parsed.jobsTable ?? {}

      return {
        stepViewType: parsed.stepViewType === 'timeline' ? 'timeline' : 'list',
        desktop: {
          horizontalSizes: Array.isArray(desktop.horizontalSizes)
            ? desktop.horizontalSizes
            : DEFAULT_CONFIG.desktop.horizontalSizes,
          verticalSizes: Array.isArray(desktop.verticalSizes)
            ? desktop.verticalSizes
            : DEFAULT_CONFIG.desktop.verticalSizes,
        },
        mobile: {
          verticalSizes: Array.isArray(mobile.verticalSizes)
            ? mobile.verticalSizes
            : DEFAULT_CONFIG.mobile.verticalSizes,
        },
        jobsTable: {
          columnVisibility:
            jobsTable.columnVisibility && typeof jobsTable.columnVisibility === 'object'
              ? jobsTable.columnVisibility
              : DEFAULT_JOBS_TABLE_COLUMN_VISIBILITY,
          columnSizing:
            jobsTable.columnSizing && typeof jobsTable.columnSizing === 'object'
              ? jobsTable.columnSizing
              : DEFAULT_JOBS_TABLE_COLUMN_SIZING,
        },
      }
    }
  } catch {
    // Ignore parsing errors
  }

  return DEFAULT_CONFIG
}

function saveConfig(config: LayoutConfig): void {
  if (typeof window === 'undefined') {
    return
  }

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
  } catch {
    // Ignore storage errors
  }
}

/** Debounce delay for column sizing saves (ms) */
const COLUMN_SIZING_SAVE_DELAY = 300

export function LayoutProvider({ children }: { children: ReactNode }) {
  // Load config synchronously on first render to avoid flash of default layout
  const [config, setConfig] = useState<LayoutConfig>(() => loadConfig())

  // Ref for debouncing column sizing saves
  const columnSizingSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const setStepViewType = useCallback((type: StepViewType) => {
    setConfig((prev) => {
      const next = { ...prev, stepViewType: type }
      saveConfig(next)
      return next
    })
  }, [])

  const setDesktopHorizontalSizes = useCallback((sizes: number[]) => {
    setConfig((prev) => {
      const next = { ...prev, desktop: { ...prev.desktop, horizontalSizes: sizes } }
      saveConfig(next)
      return next
    })
  }, [])

  const setDesktopVerticalSizes = useCallback((sizes: number[]) => {
    setConfig((prev) => {
      const next = { ...prev, desktop: { ...prev.desktop, verticalSizes: sizes } }
      saveConfig(next)
      return next
    })
  }, [])

  const setMobileVerticalSizes = useCallback((sizes: number[]) => {
    setConfig((prev) => {
      const next = { ...prev, mobile: { ...prev.mobile, verticalSizes: sizes } }
      saveConfig(next)
      return next
    })
  }, [])

  const setJobsTableColumnVisibility = useCallback((visibility: ColumnVisibilityState) => {
    setConfig((prev) => {
      const next = { ...prev, jobsTable: { ...prev.jobsTable, columnVisibility: visibility } }
      saveConfig(next)
      return next
    })
  }, [])

  const setJobsTableColumnSizing = useCallback((sizing: ColumnSizingState) => {
    // Debounce the save to localStorage to avoid flickering during drag
    if (columnSizingSaveTimeoutRef.current) {
      clearTimeout(columnSizingSaveTimeoutRef.current)
    }

    setConfig((prev) => {
      const next = { ...prev, jobsTable: { ...prev.jobsTable, columnSizing: sizing } }

      // Schedule debounced save with the new config
      columnSizingSaveTimeoutRef.current = setTimeout(() => {
        saveConfig(next)
      }, COLUMN_SIZING_SAVE_DELAY)

      return next
    })
  }, [])

  const value = useMemo(
    () => ({
      config,
      setStepViewType,
      setDesktopHorizontalSizes,
      setDesktopVerticalSizes,
      setMobileVerticalSizes,
      setJobsTableColumnVisibility,
      setJobsTableColumnSizing,
    }),
    [
      config,
      setStepViewType,
      setDesktopHorizontalSizes,
      setDesktopVerticalSizes,
      setMobileVerticalSizes,
      setJobsTableColumnVisibility,
      setJobsTableColumnSizing,
    ],
  )

  return <LayoutContext.Provider value={value}>{children}</LayoutContext.Provider>
}

export function useLayout() {
  const context = useContext(LayoutContext)
  if (!context) {
    throw new Error('useLayout must be used within a LayoutProvider')
  }
  return context
}

// Convenience hook for step view type (backwards compatible)
export function useStepView() {
  const { config, setStepViewType } = useLayout()
  return {
    viewType: config.stepViewType,
    setViewType: setStepViewType,
  }
}
