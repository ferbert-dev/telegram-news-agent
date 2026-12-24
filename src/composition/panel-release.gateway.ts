import { readFile } from "node:fs/promises";

import type {
  TelegramPanelRelease,
  TelegramPanelReleaseGateway,
} from "../telegram/telegram-panel.contracts.js";

/** The running version, with the notes the release shipped in its own image. */
export class PanelReleaseGateway implements TelegramPanelReleaseGateway {
  private readonly version: string;

  constructor(
    appVersion: string,
    private readonly startedAt: Date = new Date(),
    private readonly notesDirectory = "release-notes",
  ) {
    // ops/deploy.sh starts a release as "v2.1.2+<image tag>".
    const name = appVersion.split("+", 1)[0] ?? "";
    this.version = name.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || "local";
  }

  async read(): Promise<TelegramPanelRelease> {
    const notes = /^v\d+\.\d+\.\d+$/.test(this.version)
      ? await readFile(`${this.notesDirectory}/${this.version}.txt`, "utf8").catch(() => null)
      : null;
    return { version: this.version, startedAt: this.startedAt, notes };
  }
}
