// Tests for the system prompt: the fixed text of each version, with and without a project.

import assert from "node:assert/strict";
import { test } from "node:test";
import { localDate, renderSystemPrompt, SYSTEM_PROMPT_VERSION } from "./system-prompt.ts";

const VERSION_1_BASE = `You are an AI assistant running in Sokami, an open-source desktop application.

In this conversation you have no tools. You cannot read or change files, run commands, or reach the network; you only see what the user writes here. When a task needs something you cannot do, say so plainly and tell the user what to run or what to paste into the conversation.

Reply in the language the user writes in unless they ask for another one. Your replies are rendered as Markdown: use fenced code blocks with a language tag for code and commands, and inline code for file paths and identifiers.

Environment:
- Date: 2026-11-22
- Operating system: Windows 11 Pro 10.0.26300`;

test("version 1 without a project ends with the operating system line", () => {
  assert.equal(
    renderSystemPrompt(1, { date: "2026-11-22", os: "Windows 11 Pro 10.0.26300", project: null }),
    VERSION_1_BASE,
  );
});

test("version 1 with a project adds one line, the values as they are", () => {
  assert.equal(
    renderSystemPrompt(1, {
      date: "2026-11-22",
      os: "Windows 11 Pro 10.0.26300",
      project: { name: "My *app* (v2)", path: "D:\\Work\\my app" },
    }),
    `${VERSION_1_BASE}\n- Project: My *app* (v2) (D:\\Work\\my app). You cannot open this folder; the user may refer to files in it.`,
  );
});

test("new requests use the newest version, and a version the source lacks is an error", () => {
  assert.equal(SYSTEM_PROMPT_VERSION, 1);
  assert.throws(
    () => renderSystemPrompt(2, { date: "2026-11-22", os: "x", project: null }),
    /Unknown system prompt version: 2/,
  );
});

test("the date is the local day, zero-padded", () => {
  assert.equal(localDate(new Date(2026, 0, 5, 0, 0, 0).getTime()), "2026-01-05");
  assert.equal(localDate(new Date(2026, 10, 22, 23, 59, 59).getTime()), "2026-11-22");
});
