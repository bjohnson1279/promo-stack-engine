export type ServiceErrorCode =
  | 'RULE_NOT_FOUND'
  | 'RULE_EXISTS'
  | 'REVISION_CONFLICT'
  | 'NOTHING_TO_PUBLISH'
  | 'NOT_LIVE'
  | 'INVALID_RULE';

const STATUS: Record<ServiceErrorCode, { status: number; title: string }> = {
  RULE_NOT_FOUND: { status: 404, title: 'Not Found' },
  RULE_EXISTS: { status: 409, title: 'Conflict' },
  REVISION_CONFLICT: { status: 409, title: 'Conflict' },
  NOTHING_TO_PUBLISH: { status: 409, title: 'Conflict' },
  NOT_LIVE: { status: 409, title: 'Conflict' },
  INVALID_RULE: { status: 422, title: 'Unprocessable Entity' },
};

/** A request the service understood but refuses. */
export class ServiceError extends Error {
  public readonly status: number;
  public readonly title: string;

  constructor(
    public readonly code: ServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ServiceError';
    this.status = STATUS[code].status;
    this.title = STATUS[code].title;
  }
}
