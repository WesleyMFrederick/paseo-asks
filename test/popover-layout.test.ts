import { describe, expect, it } from "vitest";

import { popoverLayout } from "../client/popover-layout";

describe("popoverLayout", () => {
  it.each([
    [true, 12],
    [false, 16],
  ])("compact=%s pads its content and lets the scroller shrink", (compact, padding) => {
    const { scroll, content } = popoverLayout(compact);
    expect(content).toMatchObject({ padding, gap: 8 });
    expect(scroll).toEqual({ flexGrow: 0, flexShrink: 1, minHeight: 0 });
    // The host already applies the bottom safe-area inset; adding one here would double it.
    const paddingBottom = "paddingBottom" in content ? Number(content.paddingBottom) : padding;
    expect(paddingBottom).toBeLessThanOrEqual(padding);
  });
});
