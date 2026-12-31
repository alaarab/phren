import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { registerFindingCommands } from "../src/commands/finding-commands";
import { showQueueItemDetail } from "../src/queueViewer";
import { buildTreeItem } from "../src/providers/tree-nodes";
import type { QueueItemNode } from "../src/providers/tree-types";
import { fakeClient, fakeExtensionContext, ok } from "./test-helpers";

vi.mock("../src/previewPanel", () => ({ showPreview: vi.fn(), closePreview: vi.fn() }));
import { closePreview, showPreview } from "../src/previewPanel";

function handlerFor(commandId: string): (...args: unknown[]) => unknown {
  const call = vi.mocked(vscode.commands.registerCommand).mock.calls.find(([id]) => id === commandId);
  if (!call) throw new Error(`"${commandId}" was never registered`);
  return call[1] as (...args: unknown[]) => unknown;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("review queue item click", () => {
  it("opens the queue item view with the clicked item and refreshes the tree after an action", async () => {
    const client = fakeClient({ manageReviewItem: vi.fn(async () => ok({})) });
    const ctx = fakeExtensionContext({ phrenClient: client });
    registerFindingCommands(ctx);

    const node: QueueItemNode = {
      kind: "queueItem",
      projectName: "app",
      id: "q1",
      section: "Review",
      date: "2026-01-01",
      text: "Approve this claim",
      line: "Approve this claim",
      confidence: 0.88,
      risky: true,
      machine: "laptop",
      model: "m1",
      showProjectName: false,
    };
    const treeItem = buildTreeItem(node, undefined);
    const command = treeItem.command!;
    expect(command.command).toBe("phren.openQueueItem");

    handlerFor(command.command)(...(command.arguments ?? []));

    expect(showPreview).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(showPreview).mock.calls[0][0];
    expect(opts.title).toBe("Queue: app · q1");
    expect(opts.html).toContain("Approve this claim");
    expect(opts.html).toContain("88% confidence");
    expect(opts.html).toContain("Machine: laptop");
    expect(opts.html).toContain("Model: m1");

    // Dismissing the question does nothing; the page itself asks nothing, VS Code would block it.
    expect(opts.html).not.toContain("confirm(");
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(undefined);
    await opts.onMessage!({ type: "approve" });
    expect(client.manageReviewItem).not.toHaveBeenCalled();

    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce("Approve" as never);
    await opts.onMessage!({ type: "approve" });
    expect(client.manageReviewItem).toHaveBeenCalledWith("app", "Approve this claim", "approve", undefined);
    expect(closePreview).toHaveBeenCalledTimes(1);
    expect(ctx.treeDataProvider.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the view open when an edit fails, and saves on the next try", async () => {
    const manageReviewItem = vi.fn(async () => ok({})).mockRejectedValueOnce(new Error("queue is locked"));
    const refresh = vi.fn();
    showQueueItemDetail(fakeClient({ manageReviewItem }), {
      projectName: "app", id: "q1", section: "Review", date: "2026-01-01", text: "Old", line: "- Old", risky: false,
    }, refresh);
    const { onMessage } = vi.mocked(showPreview).mock.calls[0][0];

    await onMessage!({ type: "save", newText: "Old " });
    expect(manageReviewItem).not.toHaveBeenCalled();
    await onMessage!({ type: "save", newText: "New" });
    expect(closePreview).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    await onMessage!({ type: "save", newText: "New" });
    expect(manageReviewItem).toHaveBeenLastCalledWith("app", "- Old", "edit", "New");
    expect(closePreview).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
