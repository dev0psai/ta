import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMermaid } from "../src/mermaid.ts";

const src = "x\n\n```mermaid\ngraph LR\n  A[Start] --> B[Ship]\n```\n";
test("mermaid: renders diagrams, respects mode, width and surface", () => {
	const out = renderMermaid(src, { mode: "streaming", messageType: "assistant", isStreaming: false, availableWidth: 100 });
	assert.match(out, /│ Start ├/);
	assert.equal(renderMermaid(src, { mode: "off", messageType: "assistant", isStreaming: false, availableWidth: 100 }), src);
	assert.equal(renderMermaid(src, { mode: "final", messageType: "assistant", isStreaming: true, availableWidth: 100 }), src);
	assert.equal(renderMermaid(src, { mode: "streaming", messageType: "assistant-thinking", isStreaming: false, availableWidth: 100 }), src);
	assert.match(renderMermaid(src, { mode: "streaming", messageType: "assistant", isStreaming: false, availableWidth: 10 }), /needs \d+ columns, 10 available/);
});
