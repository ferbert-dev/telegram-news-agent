import "reflect-metadata";

import assert from "node:assert/strict";
import test from "node:test";

import { SELF_DECLARED_DEPS_METADATA } from "@nestjs/common/constants.js";

import { PipelineLeaseService } from "../../src/operations/application/pipeline-lease.service.js";
import { OperationsApplicationModule } from "../../src/operations/operations-application.module.js";
import {
  PIPELINE_LEASE_APPLICATION,
} from "../../src/operations/operations-application.tokens.js";
import type {
  PipelineLeasesRepositoryPort,
} from "../../src/operations/operations.interfaces.js";
import { OperationsPersistenceModule } from "../../src/operations/operations-persistence.module.js";
import {
  PIPELINE_LEASES_REPOSITORY,
} from "../../src/operations/operations.tokens.js";

test("PipelineLeaseService preserves owner fencing arguments, defaults, boolean results, and error identity", async () => {
  const calls: unknown[] = [];
  const failure = new Error("lease database unavailable");
  const leases: PipelineLeasesRepositoryPort = {
    async acquirePipelineLease(...args) {
      calls.push(["acquire", ...args]);
      return true;
    },
    async renewPipelineLease(...args) {
      calls.push(["renew", ...args]);
      return false;
    },
    async releasePipelineLease(...args) {
      calls.push(["release", ...args]);
      throw failure;
    },
  };
  const service = new PipelineLeaseService(leases);
  const request = {
    name: "daily-news-pipeline",
    ownerId: "00000000-0000-4000-8000-000000000001",
  };

  assert.equal(await service.acquire(request), true);
  assert.equal(await service.renew({ ...request, ttlSeconds: 60 }), false);
  await assert.rejects(
    service.release(request),
    (error) => error === failure,
  );
  assert.deepEqual(calls, [
    ["acquire", request.name, request.ownerId, undefined],
    ["renew", request.name, request.ownerId, 60],
    ["release", request.name, request.ownerId],
  ]);
});

test("Operations application exports only the lease port, by explicit Symbol injection", () => {
  assert.deepEqual(
    Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, PipelineLeaseService),
    [{ index: 0, param: PIPELINE_LEASES_REPOSITORY }],
  );
  assert.deepEqual(Reflect.getMetadata("imports", OperationsApplicationModule), [
    OperationsPersistenceModule,
  ]);
  assert.deepEqual(Reflect.getMetadata("exports", OperationsApplicationModule), [
    PIPELINE_LEASE_APPLICATION,
  ]);
});
