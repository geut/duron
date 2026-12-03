import type React from 'react'

/**
 * Theme values that can be applied to the dashboard.
 */
export type Theme = 'light' | 'dark'

/**
 * Theme options for configuring the dashboard theme.
 * - 'light': Always use light theme
 * - 'dark': Always use dark theme
 * - 'system': Use the system preference (default)
 */
export type ThemeOption = Theme | 'system'

/**
 * Props for the DuronDashboard component.
 */
export interface DuronDashboardProps {
  url: string

  /**
   * Enable authentication flow (login/logout) in the dashboard.
   * When disabled, the dashboard is always considered authenticated and no login screen is shown.
   * Enable it when the server uses `createServer({ login })`.
   * Defaults to false.
   */
  enableLogin?: boolean

  /**
   * Controls whether the Duron logo is shown in the navbar.
   * Defaults to true.
   */
  showLogo?: boolean

  /**
   * Controls whether the theme toggle button is shown in the navbar.
   * Defaults to true.
   */
  showThemeToggle?: boolean

  /**
   * The theme to use for the dashboard.
   * - 'light': Always use light theme
   * - 'dark': Always use dark theme
   * - 'system': Use the system preference (default)
   */
  theme?: ThemeOption

  /**
   * Custom fetch function to use for API requests.
   * This allows you to intercept, modify, or wrap fetch calls.
   * Defaults to the native fetch.
   */
  customFetch?: CustomFetch

  /**
   * Custom className to apply to the root dashboard container.
   * Merged with the default classes using clsx.
   */
  className?: string

  /**
   * Polling interval in milliseconds for real-time updates.
   * Defaults to 2000ms (2 seconds).
   */
  pollingInterval?: number
}

/**
 * Duron Dashboard React component.
 *
 * @example
 * ```tsx
 * import { DuronDashboard } from 'duron-dashboard'
 *
 * function App() {
 *   return <DuronDashboard url="http://localhost:3000/api" />
 * }
 * ```
 */
export declare const DuronDashboard: React.FC<DuronDashboardProps>
