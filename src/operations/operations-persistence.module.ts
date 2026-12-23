import { Module } from "@nestjs/common";

import { DatabaseModule } from "../database/database.module.js";
import { AgentRunsRepository } from "../database/repositories/agent-runs-repository.js";
import { ManagementEventsRepository } from "../database/repositories/management-events-repository.js";
import { NotionAuditOutboxRepository } from "../database/repositories/notion-audit-outbox-repository.js";
import { PipelineLeasesRepository } from "../database/repositories/pipeline-leases-repository.js";
import {
  AGENT_RUNS_REPOSITORY,
  MANAGEMENT_EVENTS_REPOSITORY,
  NOTION_AUDIT_OUTBOX_REPOSITORY,
  PIPELINE_LEASES_REPOSITORY,
} from "./operations.tokens.js";

@Module({
  imports: [DatabaseModule],
  providers: [
    PipelineLeasesRepository,
    NotionAuditOutboxRepository,
    AgentRunsRepository,
    ManagementEventsRepository,
    {
      provide: AGENT_RUNS_REPOSITORY,
      useExisting: AgentRunsRepository,
    },
    {
      provide: MANAGEMENT_EVENTS_REPOSITORY,
      useExisting: ManagementEventsRepository,
    },
    {
      provide: PIPELINE_LEASES_REPOSITORY,
      useExisting: PipelineLeasesRepository,
    },
    {
      provide: NOTION_AUDIT_OUTBOX_REPOSITORY,
      useExisting: NotionAuditOutboxRepository,
    },
  ],
  exports: [
    PIPELINE_LEASES_REPOSITORY,
    NOTION_AUDIT_OUTBOX_REPOSITORY,
    AGENT_RUNS_REPOSITORY,
    MANAGEMENT_EVENTS_REPOSITORY,
  ],
})
export class OperationsPersistenceModule {}
