/** Sentinel value for portfolio (all properties) mode in the property switcher. */
export const PORTFOLIO_MODE_ID = 'portfolio';

export interface PropertySummary {
  id: string;
  name: string;
  code: string;
  /** ISO 4217 from the property record — drives every money render in the UI. */
  currencyCode?: string | null;
  organizationId?: string | null;
  staffDisplayName?: string | null;
  staffLogoMediaId?: string | null;
  staffLogoUrl?: string | null;
  staffPrimaryColor?: string | null;
  staffAccentColor?: string | null;
  settings?: {
    /** Demo/staff menu: only these sidebar routes are shown for this property (all when absent). */
    staffNav?: string[];
    /** Route the home page redirects to for this property. */
    staffHome?: string;
    kpiThresholds?: {
      occupancyRate?: { warnBelow?: number; goodAbove?: number };
      adr?: { warnBelow?: number };
      revpar?: { warnBelow?: number };
      totalRevenue?: { warnBelow?: number };
    };
  } | null;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  code: string;
}
