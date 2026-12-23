import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("deployment notification script suppresses the same immutable image", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "deploy-notify-"));
  const script = path.join(fixture, "notify-deployment.sh");
  const docker = path.join(fixture, "docker");
  const calls = path.join(fixture, "docker.calls");
  const state = path.join(fixture, "notification.state");
  cpSync("ops/notify-deployment.sh", script);
  chmodSync(script, 0o755);
  writeFileSync(
    docker,
    `#!/usr/bin/env bash
if [[ "$*" == *" test -f "* ]]; then [[ "$MOCK_TYPED_NOTIFIER" == yes ]]; exit; fi
printf 'call\\n' >> "$MOCK_DOCKER_CALLS"
printf '{"event":"deployment_notification","sent":1}\\n'
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${fixture}:${process.env.PATH}`,
    MOCK_DOCKER_CALLS: calls,
    MOCK_TYPED_NOTIFIER: "yes",
    DEPLOYMENT_NOTIFICATION_STATE_FILE: state,
  };
  const first = spawnSync(script, ["bot-id", "image:sha"], {
    cwd: fixture,
    env,
    encoding: "utf8",
  });
  const second = spawnSync(script, ["bot-id", "image:sha"], {
    cwd: fixture,
    env,
    encoding: "utf8",
  });
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.equal(readFileSync(calls, "utf8"), "call\n");
  assert.equal(readFileSync(state, "utf8"), "image:sha\n");
  assert.match(second.stdout, /already recorded/);
});

test("the release notes reach the typed notifier, and older images keep their own", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "deploy-notes-"));
  const script = path.join(fixture, "notify-deployment.sh");
  const received = path.join(fixture, "received");
  cpSync("ops/notify-deployment.sh", script);
  chmodSync(script, 0o755);
  writeFileSync(path.join(fixture, "release-notes.txt"), "Что нового\n");
  writeFileSync(
    path.join(fixture, "docker"),
    `#!/usr/bin/env bash
if [[ "$*" == *" test -f "* ]]; then [[ "$MOCK_TYPED_NOTIFIER" == yes ]]; exit; fi
printf '%s\\n' "$*" > "$MOCK_RECEIVED"
if [[ "$2" == -i ]]; then cat >> "$MOCK_RECEIVED"; fi
printf '{"event":"deployment_notification","sent":1}\\n'
`,
    { mode: 0o755 },
  );
  const run = (typed) => {
    const result = spawnSync(script, ["bot-id", `image:${typed}`], {
      cwd: fixture,
      env: {
        ...process.env,
        PATH: `${fixture}:${process.env.PATH}`,
        MOCK_RECEIVED: received,
        MOCK_TYPED_NOTIFIER: typed,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    return readFileSync(received, "utf8");
  };
  assert.equal(
    run("yes"),
    "exec -i bot-id node dist/composition/release-notification-cli.js\nЧто нового\n",
  );
  assert.equal(run("no"), "exec bot-id node src/deployment-notification.js\n");
});
