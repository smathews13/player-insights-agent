import { DATABRICKS_SYMBOL } from './brand-icons';
import type { OrganizationLogoKey } from '../../shared/organization-contract';

/**
 * Committed local organization artwork: Databricks only. A customer's own
 * organization shows the logo an administrator uploaded in Settings, or its
 * monogram, so no customer artwork ships in the code.
 */
export const ORGANIZATION_LOGOS: Partial<Record<OrganizationLogoKey, string>> = {
  databricks: DATABRICKS_SYMBOL,
};
