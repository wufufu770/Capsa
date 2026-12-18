import {
  type ApprovalModel,
  approvalStep,
  captureVirtual,
  containsAnsi,
  DESIGN_TOKENS,
  type GuardSignal,
  guardTerminal,
  headroomBand,
  l3PasteTag,
  MemoryTerminal,
  PiTerminalEngine,
  paint,
  readPaste,
  renderWorkspace,
  resolveTheme,
  routeWorkspaceKey,
  tagPaste,
  unifiedRows,
  visibleWidth,
  type WorkspaceModel,
} from "@capsa/terminal-ui";
import { describe, expect, it } from "vitest";

function model(columns: number, theme = resolveTheme({ requested: "dark" })): WorkspaceModel {
  return {
    columns,
    theme,
    project: "my-backend",
    branch: "main",
    badge: columns < 80 ? "Limited" : "Native Secure",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinking: "med",
    mode: "plan",
    spentUsd: 0.14,
    budgetUsd: 20,
    headroomUsed: 0.38,
    transcript: [
      {
        role: "you",
        text: "Inspect the pool timeout. Read only.",
        paste: { lines: 62, artifactId: "art_01J" },
      },
      {
        role: "assistant",
        text: "The acquire path leaks a slot.",
        thought: "▸ Thought for 2.8s · 386 tok",
        tools: ["✓ read src/db/pool.ts (11ms)"],
      },
    ],
    todos: [{ mark: "▸", text: "Check pool release" }],
    input: "look at pool.ts",
    approval: {
      tool: "edit_file",
      path: "src/db/pool.ts",
      agent: "agent_main",
      policy: "policy: write matched · checkpoint before write",
      rows: unifiedRows("return conn;", "this.inFlight.add(conn);\nreturn conn;"),
      dangerous: false,
      expanded: true,
      awaitingReason: false,
      reason: "",
    },
  };
}

describe("interactive terminal workspace layout", () => {
  it("fits 79, 100, and 140 columns without double frames", async () => {
    expect(headroomBand(0.38)).toBe("green");
    expect(headroomBand(0.65)).toBe("yellow");
    expect(headroomBand(0.75)).toBe("orange");
    expect(headroomBand(0.9)).toBe("red");
    for (const columns of [79, 100, 140]) {
      const lines = renderWorkspace(model(columns));
      expect(lines.some((line) => visibleWidth(line) > columns)).toBe(false);
      const joined = lines.join("\n");
      expect(joined).not.toMatch(/[╔╗╚╝║═]/);
      expect(joined).toContain("capsa");
      expect(joined).toContain("[L3 paste · 62 lines · art_01J]");
      expect(joined).toContain("Allow once");
      expect(joined).toContain("Deny with reason");
      const screen = await captureVirtual(lines, columns, 48);
      expect(screen.join("\n")).toContain("capsa");
      expect(screen.join("\n")).not.toMatch(/[╔╗╚╝║═]/);
    }
    const wide = renderWorkspace(model(100)).join("\n");
    expect(wide).toContain("Native Secure");
    const compact = renderWorkspace(model(79)).join("\n");
    expect(compact).toContain("Limited");
    expect(compact).not.toContain("Shift+Tab");
  });

  it("emits no color escapes when NO_COLOR is set", async () => {
    const theme = resolveTheme({ env: { NO_COLOR: "1", COLORTERM: "truecolor" } });
    const lines = renderWorkspace(model(100, theme));
    const raw = lines.join("\n");
    expect(containsAnsi(raw)).toBe(false);
    expect(raw.includes("\u001b")).toBe(false);
    expect(raw).toContain("[PLAN]");
    expect(raw).toContain("✓");
    expect(raw).toContain("◆");
    const screen = await captureVirtual(lines, 100, 48);
    expect(screen.join("\n").includes("\u001b")).toBe(false);
  });

  it("paints the brand accent in truecolor", () => {
    const theme = resolveTheme({
      requested: "dark",
      env: { COLORTERM: "truecolor" },
    });
    const painted = paint("◤", theme, DESIGN_TOKENS.accentBrand);
    expect(painted).toContain("\u001b[38;2;79;179;169m");
    const light = resolveTheme({ requested: "light", env: { COLORTERM: "truecolor" } });
    expect(paint("◤", light, DESIGN_TOKENS.accentBrand)).toContain("\u001b[38;2;31;122;114m");
  });

  it("denies an approval with a reason inside the card", () => {
    const rows = unifiedRows("return conn;", "keep activeCount;");
    let card: ApprovalModel = {
      tool: "edit_file",
      path: "src/db/pool.ts",
      agent: "agent_main",
      policy: "ask",
      rows,
      dangerous: false,
      expanded: false,
      awaitingReason: false,
      reason: "",
    };
    let step = approvalStep(card, "r");
    card = step.model;
    expect(card.awaitingReason).toBe(true);
    for (const key of "do not change the public method") step = approvalStep(step.model, key);
    step = approvalStep(step.model, "enter");
    expect(step.decision).toBe("deny_with_reason");
    expect(step.reason).toBe("do not change the public method");
    const rendered = renderWorkspace({ ...model(100), approval: card }).join("\n");
    expect(rendered).toContain("Deny with reason");
    expect(rendered).not.toMatch(/[╔╗╚╝]/);
  });

  it("tags bracketed paste as L3", () => {
    const read = readPaste(["\u001b[200~alpha\nbeta\u001b[201~"]);
    expect(read.pastes).toEqual(["alpha\nbeta"]);
    const tagged = tagPaste(read.pastes[0] ?? "", "art_01J");
    expect(tagged).toMatchObject({
      trustClass: "L3",
      origin: "user_paste",
      artifactId: "art_01J",
    });
    expect(tagged.label).toBe(l3PasteTag("alpha\nbeta", "art_01J"));
    expect(tagged.label).toBe("[L3 paste · 2 lines · art_01J]");
  });

  it("routes steer and cancel through the engine key matcher", () => {
    expect(routeWorkspaceKey("\u001b")).toBe("steer");
    expect(routeWorkspaceKey("\u0003")).toBe("cancel");
  });

  it("restores terminal modes after SIGTERM and an uncaught exception", async () => {
    await expectRestored("SIGTERM");
    await expectRestored("uncaughtException");
  });
});

async function expectRestored(signal: GuardSignal): Promise<void> {
  const host = new MemoryTerminal(80, 24);
  const engine = new PiTerminalEngine(host);
  const source = new FakeSignals();
  const release = guardTerminal(() => engine.stop(), source);
  await engine.start({
    columns: 80,
    rows: 24,
    theme: resolveTheme({ requested: "dark" }),
  });
  expect(host.modes.raw).toBe(true);
  expect(host.modes.cursorHidden).toBe(true);
  expect(host.modes.bracketedPaste).toBe(true);
  source.emit(signal);
  await Promise.resolve();
  expect(host.modes).toEqual({
    raw: false,
    cursorHidden: false,
    bracketedPaste: false,
    alternateScreen: false,
  });
  expect(host.writes.join("")).toContain("\u001b[?25h");
  expect(host.writes.join("")).toContain("\u001b[?2004l");
  release();
}

class FakeSignals {
  private readonly listeners = new Map<GuardSignal, Set<() => void>>();

  on(signal: GuardSignal, listener: () => void): void {
    const set = this.listeners.get(signal) ?? new Set();
    set.add(listener);
    this.listeners.set(signal, set);
  }

  off(signal: GuardSignal, listener: () => void): void {
    this.listeners.get(signal)?.delete(listener);
  }

  emit(signal: GuardSignal): void {
    for (const listener of this.listeners.get(signal) ?? []) listener();
  }
}
