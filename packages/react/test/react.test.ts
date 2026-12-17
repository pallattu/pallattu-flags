import { PallattuWebClient } from "@pallattu/flags-web";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  FlagsProvider,
  useBooleanFlag,
  useNumberFlag,
  useObjectFlag,
  useStringFlag,
} from "../src/index.js";

function FlagPreview() {
  const beta = useBooleanFlag("beta", false);
  const label = useStringFlag("label", "Standard");
  const limit = useNumberFlag("limit", 10);
  const theme = useObjectFlag("theme", { mode: "light" });

  return createElement(
    "div",
    null,
    `${beta}:${label}:${limit}:${String(theme.mode)}`
  );
}

describe("@pallattu/flags-react", () => {
  it("renders flag values via FlagsProvider and updates when flags change", () => {
    const client = new PallattuWebClient({
      syncMode: "manual",
      cacheKey: false,
      initialFlags: [
        { key: "beta", value: true, reason: "STATIC" },
        { key: "label", value: "Pro", reason: "STATIC" },
        { key: "limit", value: 50, reason: "STATIC" },
        { key: "theme", value: { mode: "dark" }, reason: "STATIC" },
      ],
    });

    const first = renderToStaticMarkup(
      createElement(FlagsProvider, { client }, createElement(FlagPreview))
    );
    expect(first).toBe("<div>true:Pro:50:dark</div>");

    client.setFlags([
      { key: "beta", value: false, reason: "STATIC" },
      { key: "label", value: "Starter", reason: "STATIC" },
      { key: "limit", value: 25, reason: "STATIC" },
      { key: "theme", value: { mode: "light" }, reason: "STATIC" },
    ]);

    const second = renderToStaticMarkup(
      createElement(FlagsProvider, { client }, createElement(FlagPreview))
    );
    expect(second).toBe("<div>false:Starter:25:light</div>");
    client.close();
  });

  it("creates an internal client from options and context props cleanly", () => {
    const html = renderToStaticMarkup(
      createElement(
        FlagsProvider,
        {
          options: {
            syncMode: "manual",
            cacheKey: false,
            initialFlags: [{ key: "beta", value: true, reason: "STATIC" }],
          },
          context: { targetingKey: "user-42", platform: "web" },
        },
        createElement(FlagPreview)
      )
    );
    expect(html).toBe("<div>true:Standard:10:light</div>");
  });
});
