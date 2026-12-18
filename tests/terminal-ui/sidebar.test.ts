import {
  captureVirtual,
  containsAnsi,
  renderWorkspace,
  resolveTheme,
  routeWorkspaceKey,
  sidebarVisible,
  toggleSidebar,
  visibleWidth,
  type WorkspaceModel,
} from "@capsa/terminal-ui";
import { describe, expect, it } from "vitest";

function frame(
  columns: number,
  open: boolean,
  theme = resolveTheme({ requested: "dark" }),
): WorkspaceModel {
  return {
    columns,
    theme,
    project: "my-backend",
    branch: "main",
    badge: "Native Secure",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinking: "med",
    mode: "exec",
    spentUsd: 0.29,
    budgetUsd: 20,
    headroomUsed: 0.54,
    transcript: [
      {
        role: "assistant",
        text: "The read-only branch recorded the engine line.",
        thought: "▸ Thought for 1.9s · 240 tok",
      },
    ],
    todos: [{ mark: "▸", text: "Check pool release" }],
    input: "",
    sidebar: {
      open,
      slotsUsed: 2,
      slotsMax: 2,
      spawnsLeft: "3/4",
      branches: [
        {
          id: "br_01",
          mode: "readonly",
          tokensLabel: "18.4k tok",
          readSet: "src/db/**",
          age: "42s",
          status: "running",
        },
      ],
      ledger: [
        { trust: "D", itemId: "con_01", text: "read only" },
        { trust: "F", itemId: "fact_17", text: "engine", badge: "observation" },
        { trust: "F", itemId: "fact_18", text: "catch", badge: "assertion" },
      ],
      todos: [
        { mark: "✓", text: "Inspect the pool" },
        { mark: "▸", text: "Check the catch path" },
        { mark: "○", text: "Write a regression" },
      ],
    },
  };
}

describe("wide sidebar", () => {
  it("shows View C at 140 columns and keeps it closed below 120", async () => {
    expect(toggleSidebar(false, 140)).toBe(true);
    expect(toggleSidebar(true, 140)).toBe(false);
    expect(toggleSidebar(false, 119)).toBe(false);
    expect(toggleSidebar(true, 80)).toBe(false);
    expect(sidebarVisible(140, true)).toBe(true);
    expect(sidebarVisible(100, true)).toBe(false);
    expect(routeWorkspaceKey("\u0002")).toBe("sidebar");
    const wide = renderWorkspace(frame(140, true));
    const joined = wide.join("\n");
    expect(joined).toContain("BRANCHES");
    expect(joined).toContain("slots 2/2");
    expect(joined).toContain("LEDGER (/review)");
    expect(joined).toContain("[OBS · VERIFIED]");
    expect(joined).toContain("[ASSERT · ACCEPTED]");
    expect(joined).toContain("Ctrl+B hide sidebar");
    expect(joined).not.toMatch(/[╔╗╚╝║═]/);
    for (const line of wide) expect(visibleWidth(line)).toBeLessThanOrEqual(140);
    const screen = await captureVirtual(wide, 140, 48);
    expect(screen.join("\n")).toContain("capsa");
    expect(screen.join("\n")).toContain("BRANCHES");
    const narrow = renderWorkspace(frame(100, true)).join("\n");
    expect(narrow).not.toContain("BRANCHES");
    expect(narrow).not.toContain("LEDGER (/review)");
    const compact = renderWorkspace(frame(79, true)).join("\n");
    expect(compact).not.toContain("BRANCHES");
  });

  it("emits no color escapes for the sidebar when NO_COLOR is set", async () => {
    const theme = resolveTheme({ env: { NO_COLOR: "1", COLORTERM: "truecolor" } });
    const lines = renderWorkspace(frame(140, true, theme));
    const raw = lines.join("\n");
    expect(containsAnsi(raw)).toBe(false);
    expect(raw.includes("\u001b")).toBe(false);
    expect(raw).toContain("[EXEC]");
    expect(raw).toContain("✓");
    const screen = await captureVirtual(lines, 140, 48);
    expect(screen.join("\n").includes("\u001b")).toBe(false);
  });
});
