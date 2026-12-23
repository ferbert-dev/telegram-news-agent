export type PipelineLeaseRequest = {
  name: string;
  ownerId: string;
  ttlSeconds?: number;
};

export type PipelineLeaseReleaseRequest = Omit<
  PipelineLeaseRequest,
  "ttlSeconds"
>;

export interface PipelineLeaseApplicationPort {
  acquire(request: PipelineLeaseRequest): Promise<boolean>;
  renew(request: PipelineLeaseRequest): Promise<boolean>;
  release(request: PipelineLeaseReleaseRequest): Promise<boolean>;
}
