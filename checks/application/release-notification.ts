import assert from "node:assert/strict";
import test from "node:test";

import {
  renderReleaseNotification,
  sendReleaseNotification,
} from "../../src/composition/release-notification-cli.js";

test("the release message names the version once and carries the notes", () => {
  const message = renderReleaseNotification("v2.1.0+v2.1.0", "Что нового:\n- Сторож\n");
  assert.match(message, /^🚀 Вышла версия v2\.1\.0\n🟢/);
  assert.ok(message.endsWith("\n\nЧто нового:\n- Сторож"));
  assert.ok(!renderReleaseNotification("v2.1.0", " \n").endsWith("\n"));
  assert.ok(renderReleaseNotification("v2.1.0", "x".repeat(9_000)).length < 4_096);
});

test("the release message goes to private chats only, once each, and survives a failure", async () => {
  const sent: unknown[] = [];
  const outcome = await sendReleaseNotification({
    chatIds: ["1", "1", "2", "3"],
    message: "hello",
    async telegram(method, body) {
      if (method === "getChat") return { type: body.chat_id === "2" ? "supergroup" : "private" };
      if (body.chat_id === "3") throw new Error("blocked");
      sent.push(body);
      return {};
    },
  });
  assert.deepEqual(sent, [{ chat_id: "1", text: "hello" }]);
  assert.deepEqual(outcome, { sent: 1, skipped: 1, failed: 1 });
});
