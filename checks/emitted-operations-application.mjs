import assert from "node:assert/strict";

const { PipelineLeaseService } = await import(
  "../dist/operations/application/pipeline-lease.service.js"
);
const { OperationsApplicationModule } = await import(
  "../dist/operations/operations-application.module.js"
);
const tokens = await import(
  "../dist/operations/operations-application.tokens.js"
);

const leaseCalls = [];
const leases = new PipelineLeaseService({
  async acquirePipelineLease(...args) {
    leaseCalls.push(["acquire", ...args]);
    return true;
  },
  async renewPipelineLease(...args) {
    leaseCalls.push(["renew", ...args]);
    return true;
  },
  async releasePipelineLease(...args) {
    leaseCalls.push(["release", ...args]);
    return true;
  },
});
assert.equal(
  await leases.acquire({ name: "emitted", ownerId: "owner", ttlSeconds: 30 }),
  true,
);
assert.deepEqual(leaseCalls[0], ["acquire", "emitted", "owner", 30]);

assert.deepEqual(Reflect.getMetadata("exports", OperationsApplicationModule), [
  tokens.PIPELINE_LEASE_APPLICATION,
]);
