import "reflect-metadata";

import { pathToFileURL } from "node:url";

import { CatalogApplicationModule } from "../catalog/catalog-application.module.js";
import { CatalogService } from "../catalog/application/catalog.service.js";
import type { CatalogPersistence } from "../catalog/catalog-persistence.js";
import { assertPublicHttpUrl } from "../research/public-url.js";
import { OperationsPersistenceModule } from "../operations/operations-persistence.module.js";
import {
  commandReference,
  reportOperatorFailure,
  requiredArgument,
  runOperatorCommand,
  writeLine,
  type OperatorOutput,
} from "./operator-cli.js";

const COMMANDS = ["list", "add", "enable", "disable"] as const;
const SOURCE_TYPES = ["rss", "website", "api", "manual"];

export type SourceRegistry = Pick<
  CatalogPersistence,
  "listSourceHealth" | "upsertSource" | "setSourceEnabled"
>;

/** Runs one command and returns its outcome for the run record. */
export async function executeSourcesCommand(
  command: string | undefined,
  args: readonly string[],
  registry: SourceRegistry,
  write: OperatorOutput = writeLine,
): Promise<string> {
  if (command === "list") {
    for (const source of await registry.listSourceHealth()) {
      write(
        [
          source.id,
          source.name,
          source.source_type,
          source.enabled ? "enabled" : "disabled",
          source.disabled_until
            ? `quarantined-until=${new Date(source.disabled_until).toISOString()}`
            : "available",
          `failures=${source.consecutive_failures ?? 0}`,
          `topics=${(source.topic_codes ?? []).join(",")}`,
          source.feed_url ?? "",
        ].join("\t"),
      );
    }
    return "listed";
  }

  if (command === "add") {
    const name = requiredArgument(args, "--name");
    const feedUrl = assertPublicHttpUrl(requiredArgument(args, "--feed")).toString();
    const sourceType = args.includes("--type") ? requiredArgument(args, "--type") : "rss";
    const homepageUrl = args.includes("--homepage")
      ? assertPublicHttpUrl(requiredArgument(args, "--homepage")).toString()
      : new URL(feedUrl).origin;
    const score = args.includes("--score")
      ? Number(requiredArgument(args, "--score"))
      : 70;
    if (!Number.isInteger(score) || score < 0 || score > 100) {
      throw new Error("--score must be an integer from 0 to 100");
    }
    if (!SOURCE_TYPES.includes(sourceType)) {
      throw new Error("--type must be rss, website, api, or manual");
    }

    const source = await registry.upsertSource({
      name,
      feed_url: feedUrl,
      homepage_url: homepageUrl,
      source_type: sourceType,
      reliability_score: score,
      enabled: true,
      is_primary: args.includes("--primary"),
    });
    write(`Saved source ${source.id}: ${source.name}`);
    return "saved";
  }

  if (command === "enable" || command === "disable") {
    const enabled = command === "enable";
    const source = await registry.setSourceEnabled(
      requiredArgument(args, "--id"),
      enabled,
    );
    write(`${enabled ? "Enabled" : "Disabled"} ${source.name}`);
    return enabled ? "enabled" : "disabled";
  }

  throw new Error(
    "Usage: sources <list|add|enable|disable> [--name NAME --feed URL --type TYPE --homepage URL --score N --primary | --id UUID]",
  );
}

export async function runSourcesCli(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  await runOperatorCommand({
    module: {
      module: class SourcesCliModule {},
      imports: [CatalogApplicationModule, OperationsPersistenceModule],
    },
    kind: "operator_sources",
    reference: commandReference(command, args, COMMANDS),
    execute: (application) =>
      executeSourcesCommand(
        command,
        args,
        application.get(CatalogService, { strict: false }),
      ),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSourcesCli(process.argv.slice(2)).catch(reportOperatorFailure);
}
