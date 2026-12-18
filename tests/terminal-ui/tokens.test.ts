import { CAPSA_PRODUCT } from "@capsa/shared-types";
import { runTerminalWorkspace } from "@capsa/terminal";
import { DESIGN_TOKENS, MARK, resolveTheme, UnboundTerminalEngine } from "@capsa/terminal-ui";
import { describe, expect, it } from "vitest";

describe("terminal workspace tokens", () => {
  it("uses the Capsa accent and degrades when NO_COLOR is set", () => {
    expect(MARK).toBe("◤");
    expect(DESIGN_TOKENS.accentBrand.dark.hex).toBe("#4FB3A9");
    expect(DESIGN_TOKENS.accentBrand.light.hex).toBe("#1F7A72");
    expect(DESIGN_TOKENS.accentBrand.dark.hex).toBe(CAPSA_PRODUCT.accentDark);
    expect(DESIGN_TOKENS.accentBrand.light.hex).toBe(CAPSA_PRODUCT.accentLight);
    expect(DESIGN_TOKENS.accentBrand.dark.ansi256).toBe(73);
    expect(DESIGN_TOKENS.accentBrand.light.ansi256).toBe(30);
    expect(DESIGN_TOKENS.accentPlan.dark.hex).toBe("#A371F7");
    expect(DESIGN_TOKENS.semDanger.light.hex).toBe("#CF222E");

    expect(resolveTheme({ requested: "light" })).toMatchObject({
      mode: "light",
      source: "requested",
      accentHex: "#1F7A72",
    });
    expect(
      resolveTheme({
        requested: "dark",
        env: { NO_COLOR: "", CAPSA_THEME: "light", COLORTERM: "truecolor" },
      }),
    ).toMatchObject({ mode: "no_color", source: "NO_COLOR", truecolor: true, accentHex: null });
    expect(resolveTheme({ env: { CAPSA_THEME: "light" } })).toMatchObject({
      mode: "light",
      source: "CAPSA_THEME",
    });
    expect(resolveTheme({ requested: "auto", detectedBackground: "light" }).mode).toBe("light");
    expect(resolveTheme({ requested: "auto" })).toMatchObject({
      mode: "dark",
      source: "auto-default",
    });
  });

  it("does not start a rendering engine or change the terminal", async () => {
    const lines: string[] = [];
    expect(runTerminalWorkspace({ log: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toBe("◤ capsa");
    expect(lines.join("\n")).not.toMatch(/tui/i);
    const engine = new UnboundTerminalEngine();
    await expect(
      engine.start({
        columns: 80,
        rows: 24,
        theme: resolveTheme({ requested: "dark" }),
      }),
    ).rejects.toThrow(/not implemented/);
    await engine.stop();
  });
});
