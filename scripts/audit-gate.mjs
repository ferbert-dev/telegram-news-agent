// CI audit gate: `npm audit --omit=dev --audit-level=high` with a short, expiring exception list.
// Remove an entry as soon as a fix is installable; an expired entry blocks CI again.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// domutils is only fixed in 4.x, which cheerio 1.2.0 (the latest release) cannot run on.
export const EXCEPTIONS = [
  { id: "GHSA-42h4-gpjh-8xhf", expires: "2027-01-31" }, // removeSubsets() CPU use on huge documents
  { id: "GHSA-67qx-9g9r-35qr", expires: "2027-01-31" }, // getFeed(), not called by this application
];

export function blockingAdvisories(report, today, exceptions = EXCEPTIONS) {
  if (!report?.vulnerabilities || !report.metadata) {
    throw new Error("npm audit returned no vulnerability report");
  }
  const allowed = new Set(exceptions.filter((e) => today <= e.expires).map((e) => e.id));
  const blocking = new Map();
  for (const { via } of Object.values(report.vulnerabilities)) {
    for (const advisory of via) {
      if (typeof advisory !== "object" || !["high", "critical"].includes(advisory.severity)) continue;
      const id = advisory.url?.split("/").pop();
      if (!allowed.has(id)) blocking.set(id, `${advisory.severity} ${advisory.name} ${advisory.url}`);
    }
  }
  return [...blocking.values()];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let output;
  try {
    output = execFileSync("npm", ["audit", "--omit=dev", "--json"], { encoding: "utf8" });
  } catch (error) {
    output = error.stdout; // npm audit exits 1 when it finds anything
  }
  const blocking = blockingAdvisories(JSON.parse(output), new Date().toISOString().slice(0, 10));
  for (const line of blocking) console.error(line);
  console.log(`audit gate: ${blocking.length} blocking advisories`);
  process.exitCode = blocking.length ? 1 : 0;
}
