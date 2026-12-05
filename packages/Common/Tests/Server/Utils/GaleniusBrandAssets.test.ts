import { describe, expect, test } from "@jest/globals";
import fs from "fs";
import path from "path";
import {
  BrandAssetsPath,
  BrandAssetsRouteSegment,
  GaleniusDarkLogoUrl,
  GaleniusFaviconUrl,
  GaleniusLogoUrl,
  VendorAssetsRoute,
} from "../../../Server/Utils/VendorAssets";
import ProductBrandingUtil from "../../../Types/Branding/ProductBranding";

/*
 * The Galenius community profile's images (Static/Brand/galenius): the
 * wordmark for light backgrounds, the wordmark for dark backgrounds, and the
 * emblem alone (the browser tab's icon, the Dashboard header's mark on a
 * phone). Pinned: each address is under the brand mount every service
 * answers, names a file that ships, passes ProductBranding's same-host
 * check, and is a self-contained SVG - outlined lettering, no font, script,
 * link or image to fetch - so it draws the same in an <img> on every host,
 * offline included.
 */

const PREFIX: string = `${VendorAssetsRoute}/${BrandAssetsRouteSegment}/`;

const fileFor: (url: string) => string = (url: string): string => {
  return path.join(BrandAssetsPath, url.slice(PREFIX.length));
};

const svgAt: (url: string) => string = (url: string): string => {
  return fs.readFileSync(fileFor(url), "utf8");
};

const ADDRESSES: Array<[string, string]> = [
  ["logo", GaleniusLogoUrl],
  ["dark logo", GaleniusDarkLogoUrl],
  ["favicon", GaleniusFaviconUrl],
];

describe("the Galenius brand images", () => {
  test("live at the addresses the profile hands the frontends", () => {
    expect(GaleniusLogoUrl).toBe(
      "/oneuptime-assets/brand/galenius/galenius-logo-v1.svg",
    );
    expect(GaleniusDarkLogoUrl).toBe(
      "/oneuptime-assets/brand/galenius/galenius-logo-dark-v1.svg",
    );
    expect(GaleniusFaviconUrl).toBe(
      "/oneuptime-assets/brand/galenius/galenius-mark-v1.svg",
    );
  });

  test.each(ADDRESSES)(
    "the %s is a file that ships, at a same-host address",
    (_name: string, url: string) => {
      expect(url.startsWith(PREFIX)).toBe(true);
      expect(ProductBrandingUtil.isSameHostPath(url)).toBe(true);
      expect(fs.existsSync(fileFor(url))).toBe(true);
    },
  );

  test.each(ADDRESSES)(
    "the %s is a self-contained SVG",
    (_name: string, url: string) => {
      const svg: string = svgAt(url);

      expect(svg.startsWith("<svg ")).toBe(true);
      expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(svg).toMatch(/viewBox="[\d. -]+"/);
      expect(svg).toContain('role="img"');
      // Lettering outlined, nothing fetched, nothing run.
      expect(svg).not.toMatch(/<(text|script|image|use|style|foreignObject)\b/);
      expect(svg).not.toMatch(/\bhref=/);
      expect(svg).not.toMatch(/url\((?!#)/);
      expect(svg).not.toMatch(/\son[a-z]+=/i);
      // Small enough to send with every page that shows it.
      expect(Buffer.byteLength(svg)).toBeLessThan(16 * 1024);
    },
  );

  test("each draws the emblem in its own magenta-to-violet ramps", () => {
    for (const [, url] of ADDRESSES) {
      const svg: string = svgAt(url);

      expect(svg).toContain('stop-color="#ec3dff"');
      expect(svg).toContain('stop-color="#7a2a96"');
      expect(svg).toContain('stop-color="#e94bff"');
    }
  });

  test("the emblem alone is its two letterforms, G and N", () => {
    expect(svgAt(GaleniusFaviconUrl).match(/<path\b/g)).toHaveLength(2);
  });

  test("the wordmark's letters are dark on the light logo and light on the dark one", () => {
    const light: string = svgAt(GaleniusLogoUrl);
    const dark: string = svgAt(GaleniusDarkLogoUrl);

    expect(light).toContain('fill="#111827"');
    expect(light).not.toContain('fill="#f8fafc"');
    expect(dark).toContain('fill="#f8fafc"');
    expect(dark).not.toContain('fill="#111827"');
    // Emblem, then "Galenius", then "Nodes".
    expect(light.match(/<path\b/g)).toHaveLength(4);
    expect(dark.match(/<path\b/g)).toHaveLength(4);
  });

  test("the wordmark is a letterbox the dashboards' headers can hold", () => {
    const viewBox: Array<number> = svgAt(GaleniusLogoUrl)
      .match(/viewBox="([\d. -]+)"/)![1]!
      .split(" ")
      .map(Number);
    const aspect: number = viewBox[2]! / viewBox[3]!;

    // OneUptime's wordmark is 5:1; the header holds 12rem at 2rem tall (6:1).
    expect(aspect).toBeGreaterThan(4);
    expect(aspect).toBeLessThanOrEqual(6);
  });
});
