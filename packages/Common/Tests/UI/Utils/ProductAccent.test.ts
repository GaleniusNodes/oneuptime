import { afterEach, describe, expect, test } from "@jest/globals";
import ProductAccentUtil, {
  getProductAccent,
  PRODUCT_ACCENT_ATTRIBUTE,
} from "../../../UI/Utils/ProductAccent";

/*
 * The installation's accent on <html> (Common/UI/Utils/ProductAccent.ts),
 * read from what env.js carries (PRODUCT_BRANDING). Pinned: no mark without
 * an accent the branding names - so an installation without one keeps
 * OneUptime's colours exactly - the mark when it names one, and none on a
 * page that is its owner's (a public form).
 */

const setBranding: (value: string | null) => void = (
  value: string | null,
): void => {
  const browserWindow: { process?: { env?: Record<string, unknown> } } =
    window as unknown as { process?: { env?: Record<string, unknown> } };

  browserWindow.process = browserWindow.process || {};
  browserWindow.process.env = browserWindow.process.env || {};

  if (value === null) {
    delete browserWindow.process.env["PRODUCT_BRANDING"];
  } else {
    browserWindow.process.env["PRODUCT_BRANDING"] = value;
  }
};

const GALENIUS: string = JSON.stringify({
  productName: "Galenius Uptime",
  logoUrl: "/oneuptime-assets/brand/galenius/galenius-logo-v1.svg",
  darkLogoUrl: "/oneuptime-assets/brand/galenius/galenius-logo-dark-v1.svg",
  faviconUrl: "/oneuptime-assets/brand/galenius/galenius-mark-v1.svg",
  accent: "galenius",
});

const markOnPage: () => string | null = (): string | null => {
  return document.documentElement.getAttribute(PRODUCT_ACCENT_ATTRIBUTE);
};

afterEach(() => {
  setBranding(null);
  document.documentElement.removeAttribute(PRODUCT_ACCENT_ATTRIBUTE);
});

describe("the installation's accent", () => {
  test("is the mark CSS looks for", () => {
    expect(PRODUCT_ACCENT_ATTRIBUTE).toBe("data-ou-accent");
  });

  test("no branding: no accent, no mark", () => {
    ProductAccentUtil.apply();

    expect(getProductAccent()).toBeNull();
    expect(markOnPage()).toBeNull();
  });

  test("a branding of its own that names no accent keeps OneUptime's colours", () => {
    setBranding(
      JSON.stringify({ productName: "Acme", logoUrl: "/api/branding/logo" }),
    );

    ProductAccentUtil.apply();

    expect(getProductAccent()).toBeNull();
    expect(markOnPage()).toBeNull();
  });

  test("an accent the frontends do not know is dropped", () => {
    setBranding(JSON.stringify({ productName: "Acme", accent: "neon" }));

    ProductAccentUtil.apply();

    expect(getProductAccent()).toBeNull();
    expect(markOnPage()).toBeNull();
  });

  test("the Galenius profile marks the page", () => {
    setBranding(GALENIUS);

    ProductAccentUtil.apply();

    expect(getProductAccent()).toBe("galenius");
    expect(markOnPage()).toBe("galenius");
  });

  test("an owner's page is left unmarked, and loses a mark it had", () => {
    setBranding(GALENIUS);
    ProductAccentUtil.apply();
    expect(markOnPage()).toBe("galenius");

    ProductAccentUtil.apply({
      isOwnersPage: (): boolean => {
        return true;
      },
    });

    expect(markOnPage()).toBeNull();
  });

  test("a mark is taken off when the branding no longer names an accent", () => {
    setBranding(GALENIUS);
    ProductAccentUtil.apply();

    setBranding(null);
    ProductAccentUtil.apply();

    expect(markOnPage()).toBeNull();
  });
});
