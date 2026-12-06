import { BILLING_ENABLED, IS_ENTERPRISE_EDITION } from "Common/UI/Config";

/*
 * Whether this server shows OneUptime Health > Operations: on a self-hosted
 * Community installation only.
 *
 *  - IS_ENTERPRISE_EDITION is the edition the server runs (true only when
 *    the ee code is loaded), so an Enterprise server keeps its own Health
 *    pages and Query Console exactly as they are and never shows these.
 *  - BILLING_ENABLED is OneUptime Cloud, where nothing instance-level is
 *    offered to run.
 *
 * Read at call time, never at module load, so tests that pin the flags see
 * the value they set.
 */
export const isCommunityOperationsAvailable: () => boolean = (): boolean => {
  return !IS_ENTERPRISE_EDITION && !BILLING_ENABLED;
};
