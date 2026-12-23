import "reflect-metadata";

import { Module } from "@nestjs/common";

import { PipelineLeaseService } from "./application/pipeline-lease.service.js";
import { PIPELINE_LEASE_APPLICATION } from "./operations-application.tokens.js";
import { OperationsPersistenceModule } from "./operations-persistence.module.js";

/** Finite operations use cases. No worker loop is started here. */
@Module({
  imports: [OperationsPersistenceModule],
  providers: [
    PipelineLeaseService,
    {
      provide: PIPELINE_LEASE_APPLICATION,
      useExisting: PipelineLeaseService,
    },
  ],
  exports: [PIPELINE_LEASE_APPLICATION],
})
export class OperationsApplicationModule {}
