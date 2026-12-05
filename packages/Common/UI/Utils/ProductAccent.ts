import { getProductBranding } from "./ProductBranding";
import {
  ProductAccent,
  ProductBranding,
} from "../../Types/Branding/ProductBranding";

/*
 * The accent the installation's branding names (ProductBranding's accent),
 * drawn by marking <html> with it: data-ou-accent="galenius" turns on the
 * rules in Common/UI/Styles/GaleniusAccent.css, which an app imports beside
 * Theme.css. Without an accent the mark is left off, and the page keeps
 * OneUptime's own colours.
 *
 * An app marks the page as it starts, before its first render, so no frame
 * is painted in the other accent: the page has drawn nothing but its
 * background until then.
 */

export const PRODUCT_ACCENT_ATTRIBUTE: string = "data-ou-accent";

// The accent the installation's branding names, or null for OneUptime's.
export const getProductAccent: () => ProductAccent | null =
  (): ProductAccent | null => {
    const branding: ProductBranding | null = getProductBranding();

    return branding?.accent || null;
  };

export interface ApplyProductAccentOptions {
  /*
   * Whether the page is someone else's: a public form on the sign-in app
   * is its owner's page, drawn in their branding, and keeps OneUptime's
   * neutral colours rather than the installation's accent.
   */
  isOwnersPage?: (() => boolean) | undefined;
}

export default class ProductAccentUtil {
  /*
   * Mark <html> with the installation's accent, or take the mark off. Safe
   * to call again on every move to another page.
   */
  public static apply(options?: ApplyProductAccentOptions): void {
    if (typeof document === "undefined" || !document.documentElement) {
      return;
    }

    const root: HTMLElement = document.documentElement;
    const accent: ProductAccent | null = getProductAccent();

    if (!accent || options?.isOwnersPage?.()) {
      root.removeAttribute(PRODUCT_ACCENT_ATTRIBUTE);
      return;
    }

    if (root.getAttribute(PRODUCT_ACCENT_ATTRIBUTE) !== accent) {
      root.setAttribute(PRODUCT_ACCENT_ATTRIBUTE, accent);
    }
  }
}
