import {describe, expect, it} from "bun:test";
import {fileResponseHeaders, isInlineSafeMimeType, normalizeMimeType} from "./file-response";

describe("fileResponseHeaders", () => {
  it.each(["image/jpeg", "image/png", "image/webp", "application/pdf", "image/heic"])("serves %s inline", (type) => {
    const h = fileResponseHeaders(type, "foto.jpg", "inline");
    expect(h["Content-Type"]).toBe(type);
    expect(h["Content-Disposition"]).toStartWith("inline;");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
  });

  it.each(["text/html", "application/xhtml+xml", "text/xml", "application/javascript", "TEXT/HTML; charset=utf-8"])(
    "never renders active content %s: forced download as octet-stream",
    (type) => {
      const h = fileResponseHeaders(type, "fatura.html", "inline");
      expect(h["Content-Type"]).toBe("application/octet-stream");
      expect(h["Content-Disposition"]).toStartWith("attachment;");
    },
  );

  it("keeps SVG renderable (logos) but sandboxes it when opened directly", () => {
    const h = fileResponseHeaders("image/svg+xml", "logo.svg", "inline");
    expect(h["Content-Type"]).toBe("image/svg+xml");
    expect(h["Content-Security-Policy"]).toContain("sandbox");
    expect(h["Content-Security-Policy"]).toContain("default-src 'none'");
  });

  it("downloads office documents with their own type", () => {
    const type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const h = fileResponseHeaders(type, "fiyat listesi.xlsx", "inline");
    expect(h["Content-Type"]).toBe(type);
    expect(h["Content-Disposition"]).toBe(`attachment; filename*=UTF-8''${encodeURIComponent("fiyat listesi.xlsx")}`);
  });

  it("respects an explicit attachment disposition for safe types", () => {
    expect(fileResponseHeaders("image/png", "a.png", "attachment")["Content-Disposition"]).toStartWith("attachment;");
  });

  it("encodes Turkish file names and handles a missing type", () => {
    const h = fileResponseHeaders(undefined, "Şeker ürünü.pdf", "inline");
    expect(h["Content-Type"]).toBe("application/octet-stream");
    expect(h["Content-Disposition"]).toContain(encodeURIComponent("Şeker ürünü.pdf"));
  });

  it("omits Content-Disposition when no file name is given (logo/thumbnail)", () => {
    expect(fileResponseHeaders("image/webp", null)["Content-Disposition"]).toBeUndefined();
  });

  it("normalizes mime types", () => {
    expect(normalizeMimeType(" Image/PNG ; q=1")).toBe("image/png");
    expect(isInlineSafeMimeType("application/pdf")).toBe(true);
    expect(isInlineSafeMimeType("text/html")).toBe(false);
  });
});
