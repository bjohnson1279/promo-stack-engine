export type ServiceErrorCode =
  | 'RULE_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'RULE_EXISTS'
  | 'REVISION_CONFLICT'
  | 'NOTHING_TO_PUBLISH'
  | 'NOT_LIVE'
  | 'NOT_PAUSED'
  | 'INVALID_RULE'
  | 'CHECKOUT_NOT_FOUND'
  | 'PRICE_CHANGED'
  | 'HOLD_EXPIRED'
  | 'HOLD_CHANGED'
  | 'CHECKOUT_CONFIRMED'
  | 'CHECKOUT_RELEASED'
  | 'BUSY'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN';

const STATUS: Record<ServiceErrorCode, { status: number; title: string }> = {
  RULE_NOT_FOUND: { status: 404, title: 'Not Found' },
  VERSION_NOT_FOUND: { status: 404, title: 'Not Found' },
  RULE_EXISTS: { status: 409, title: 'Conflict' },
  REVISION_CONFLICT: { status: 409, title: 'Conflict' },
  NOTHING_TO_PUBLISH: { status: 409, title: 'Conflict' },
  NOT_LIVE: { status: 409, title: 'Conflict' },
  NOT_PAUSED: { status: 409, title: 'Conflict' },
  INVALID_RULE: { status: 422, title: 'Unprocessable Entity' },
  CHECKOUT_NOT_FOUND: { status: 404, title: 'Not Found' },
  PRICE_CHANGED: { status: 409, title: 'Conflict' },
  HOLD_EXPIRED: { status: 409, title: 'Conflict' },
  HOLD_CHANGED: { status: 409, title: 'Conflict' },
  CHECKOUT_CONFIRMED: { status: 409, title: 'Conflict' },
  CHECKOUT_RELEASED: { status: 409, title: 'Conflict' },
  BUSY: { status: 503, title: 'Service Unavailable' },
  UNAUTHENTICATED: { status: 401, title: 'Unauthorized' },
  FORBIDDEN: { status: 403, title: 'Forbidden' },
};

/** A request the service understood but refuses. */
export class ServiceError extends Error {
  public readonly status: number;
  public readonly title: string;

  constructor(
    public readonly code: ServiceErrorCode,
    message: string,
    /** Added to the response body, next to the problem fields. */
    public readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'ServiceError';
    this.status = STATUS[code].status;
    this.title = STATUS[code].title;
  }
}
