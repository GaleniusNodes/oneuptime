import ProductBrandingUtil, {
  ProductBranding,
} from "../../Types/Branding/ProductBranding";
import BillingConfig from "../BillingConfig";
import EnterpriseEdition from "../Enterprise/EnterpriseEdition";
import {
  GaleniusDarkLogoUrl,
  GaleniusFaviconUrl,
  GaleniusLogoUrl,
} from "./VendorAssets";

export function getInstallationProductBranding(): ProductBranding | null {
  if (
    process.env["ONEUPTIME_COMMUNITY_BRAND"] === "galenius" &&
    !BillingConfig.IsBillingEnabled &&
    !EnterpriseEdition.isLoaded()
  ) {
    return ProductBrandingUtil.sanitize({
      productName: "Galenius Uptime",
      websiteUrl: "https://galeniusnodes.com",
      logoUrl: GaleniusLogoUrl,
      darkLogoUrl: GaleniusDarkLogoUrl,
      faviconUrl: GaleniusFaviconUrl,
      accent: "galenius",
    });
  }

  return EnterpriseEdition.getProductBranding();
}
