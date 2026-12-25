import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { RuleDefinition } from './definition.js';
import { validateDefinition } from './definition.js';
import { ServiceError } from './errors.js';
import { keys, type TableNames } from './tables.js';
import { limitChange, type CountedLimits } from './usage-store.js';

/** Who is asking, and for which store. It comes from the caller's credentials, never from the request. */
export interface Caller {
  readonly storeId: string;
  readonly actor: string;
}

export type RuleStatus = 'DRAFT' | 'LIVE' | 'PAUSED';

export interface RuleHead {
  readonly ruleId: string;
  readonly name: string;
  readonly status: RuleStatus;
  /** Goes up on every change. An edit must name the revision it is based on. */
  readonly revision: number;
  readonly latestVersion: number;
  /** The version last put live. It stays set while the rule is paused. */
  readonly publishedVersion?: number;
  /** What the counters were last set up for. Not part of the API. */
  readonly counted?: CountedLimits;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

/** Its rule and limits are never edited once written. */
export interface RuleVersion extends RuleDefinition {
  readonly version: number;
  readonly createdAt: string;
  readonly createdBy: string;
  /** When it was last published. Missing if shoppers never got this version. */
  readonly publishedAt?: string;
  readonly publishedBy?: string;
}

export interface LiveRules {
  readonly version: number;
  readonly definitions: readonly RuleDefinition[];
}

type TransactItems = NonNullable<TransactWriteCommandInput['TransactItems']>;

const MAX_ATTEMPTS = 5;
const VERSIONS_PER_PAGE = 50;

function toHead(item: Record<string, unknown>): RuleHead {
  const { PK: _pk, SK: _sk, ...head } = item;
  return head as unknown as RuleHead;
}

function toVersion(item: Record<string, unknown>): RuleVersion {
  const { PK: _pk, SK: _sk, ...version } = item;
  return version as unknown as RuleVersion;
}

export class RuleStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: TableNames,
    private readonly now: () => Date,
  ) {}

  async list(storeId: string): Promise<RuleHead[]> {
    return (await this.queryAll(keys.ruleHead(storeId, '').PK)).map(toHead);
  }

  async getHead(storeId: string, ruleId: string): Promise<RuleHead> {
    const { Item: item } = await this.db.send(
      new GetCommand({ TableName: this.tables.rules, Key: keys.ruleHead(storeId, ruleId), ConsistentRead: true }),
    );
    if (item === undefined) {
      throw new ServiceError('RULE_NOT_FOUND', `Rule "${ruleId}" does not exist`);
    }
    return toHead(item);
  }

  async getVersion(storeId: string, ruleId: string, version: number): Promise<RuleVersion> {
    const { Item: item } = await this.db.send(
      new GetCommand({
        TableName: this.tables.rules,
        Key: keys.ruleVersion(storeId, ruleId, version),
        ConsistentRead: true,
      }),
    );
    if (item === undefined) {
      throw new ServiceError('VERSION_NOT_FOUND', `Rule "${ruleId}" has no version ${version}`);
    }
    return toVersion(item);
  }

  /** The newest versions first, starting below `before`. A page can be short, so go by `nextBefore`. */
  async listVersions(
    storeId: string,
    { ruleId, latestVersion }: RuleHead,
    before = latestVersion + 1,
  ): Promise<{ versions: RuleVersion[]; nextBefore?: number }> {
    const { PK, SK } = keys.ruleVersion(storeId, ruleId, before);
    const { Items: items = [] } = await this.db.send(
      new QueryCommand({
        TableName: this.tables.rules,
        KeyConditionExpression: 'PK = :pk AND SK < :before',
        ExpressionAttributeValues: { ':pk': PK, ':before': SK },
        ConsistentRead: true,
        ScanIndexForward: false,
        Limit: VERSIONS_PER_PAGE,
      }),
    );
    const versions = items.map(toVersion);
    const oldest = versions.at(-1)?.version ?? 1;
    // Versions count up from 1 and are never removed
    return { versions, ...(oldest > 1 ? { nextBefore: oldest } : {}) };
  }

  async create({ storeId, actor }: Caller, definition: RuleDefinition): Promise<RuleHead> {
    validateDefinition(definition);
    const at = this.now().toISOString();
    const { rule } = definition;
    const head: RuleHead = {
      ruleId: rule.id,
      name: rule.name,
      status: 'DRAFT',
      revision: 1,
      latestVersion: 1,
      updatedAt: at,
      updatedBy: actor,
    };
    await this.write(
      [
        {
          Put: {
            TableName: this.tables.rules,
            Item: { ...keys.ruleHead(storeId, rule.id), ...head },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        this.putVersion(storeId, { ...definition, version: 1, createdAt: at, createdBy: actor }),
      ],
      () => new ServiceError('RULE_EXISTS', `Rule "${rule.id}" already exists`),
    );
    return head;
  }

  /** Saves a new version. A live rule keeps its published version until the next publish. */
  async saveDraft({ storeId, actor }: Caller, definition: RuleDefinition, revision: number): Promise<RuleHead> {
    validateDefinition(definition);
    const { rule } = definition;
    const head = await this.getHeadAt(storeId, rule.id, revision);
    const at = this.now().toISOString();
    const next: RuleHead = {
      ...head,
      name: rule.name,
      revision: revision + 1,
      latestVersion: head.latestVersion + 1,
      updatedAt: at,
      updatedBy: actor,
    };
    await this.write(
      [
        this.replaceHead(storeId, next, revision),
        this.putVersion(storeId, { ...definition, version: next.latestVersion, createdAt: at, createdBy: actor }),
      ],
      () => this.revisionConflict(rule.id),
    );
    return next;
  }

  /** Puts the latest version live, or the given one, which can be older than the live one. */
  async publish(caller: Caller, ruleId: string, revision: number, version?: number): Promise<RuleHead> {
    const head = await this.getHeadAt(caller.storeId, ruleId, revision);
    const chosen = version ?? head.latestVersion;
    if (head.status === 'LIVE' && head.publishedVersion === chosen) {
      throw new ServiceError('NOTHING_TO_PUBLISH', `Version ${chosen} of rule "${ruleId}" is already live`);
    }
    return this.putLive(caller, head, chosen, 'publish');
  }

  /** Puts a paused rule live again with the version it had, whatever was saved since. */
  async resume(caller: Caller, ruleId: string, revision: number): Promise<RuleHead> {
    const head = await this.getHeadAt(caller.storeId, ruleId, revision);
    if (head.status !== 'PAUSED' || head.publishedVersion === undefined) {
      throw new ServiceError('NOT_PAUSED', `Rule "${ruleId}" is not paused`);
    }
    return this.putLive(caller, head, head.publishedVersion, 'resume');
  }

  /**
   * The rule, its counters, and the marker that tells readers to reload change together
   * or not at all.
   */
  private async putLive(
    { storeId, actor }: Caller,
    head: RuleHead,
    version: number,
    action: 'publish' | 'resume',
  ): Promise<RuleHead> {
    const { ruleId, revision } = head;
    const definition = await this.getVersion(storeId, ruleId, version);
    // Checked again, because the engine may have changed since this version was saved
    validateDefinition(definition);

    const at = this.now().toISOString();
    const { counted, update } = limitChange(head.counted ?? {}, definition.limits);
    const next: RuleHead = {
      ...head,
      status: 'LIVE',
      counted,
      revision: revision + 1,
      publishedVersion: version,
      updatedAt: at,
      updatedBy: actor,
    };
    await this.write(
      [
        this.replaceHead(storeId, next, revision),
        {
          Put: {
            TableName: this.tables.rules,
            Item: {
              ...keys.liveRule(storeId, ruleId),
              version,
              rule: definition.rule,
              ...(definition.limits !== undefined ? { limits: definition.limits } : {}),
            },
          },
        },
        ...(action === 'publish'
          ? [
              {
                Update: {
                  TableName: this.tables.rules,
                  Key: keys.ruleVersion(storeId, ruleId, version),
                  UpdateExpression: 'SET publishedAt = :at, publishedBy = :actor',
                  ExpressionAttributeValues: { ':at': at, ':actor': actor },
                },
              },
            ]
          : []),
        this.bumpLiveMarker(storeId),
        ...(update !== undefined
          ? [{ Update: { TableName: this.tables.usage, Key: keys.ruleTotal(storeId, ruleId), ...update } }]
          : []),
      ],
      () => this.revisionConflict(ruleId),
    );
    return next;
  }

  /**
   * Takes a live rule off. It asks for no revision, because stopping an offer must not
   * fail over someone else's edit. Pausing twice is the same as pausing once.
   */
  async pause({ storeId, actor }: Caller, ruleId: string): Promise<RuleHead> {
    for (let attempt = 1; ; attempt += 1) {
      const head = await this.getHead(storeId, ruleId);
      if (head.status === 'PAUSED') {
        return head;
      }
      if (head.status === 'DRAFT') {
        throw new ServiceError('NOT_LIVE', `Rule "${ruleId}" was never published`);
      }
      const next: RuleHead = {
        ...head,
        status: 'PAUSED',
        revision: head.revision + 1,
        updatedAt: this.now().toISOString(),
        updatedBy: actor,
      };
      try {
        await this.write(
          [
            this.replaceHead(storeId, next, head.revision),
            { Delete: { TableName: this.tables.rules, Key: keys.liveRule(storeId, ruleId) } },
            this.bumpLiveMarker(storeId),
          ],
          () => this.revisionConflict(ruleId),
        );
        return next;
      } catch (error) {
        const changedMeanwhile = error instanceof ServiceError && error.code === 'REVISION_CONFLICT';
        if (!changedMeanwhile || attempt === MAX_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  async getLiveVersion(storeId: string): Promise<number> {
    const { Item: item } = await this.db.send(
      new GetCommand({ TableName: this.tables.rules, Key: keys.liveMarker(storeId), ConsistentRead: true }),
    );
    return (item?.['version'] as number | undefined) ?? 0;
  }

  async getLiveDefinitions(storeId: string): Promise<RuleDefinition[]> {
    return (await this.queryAll(keys.liveRule(storeId, '').PK)).map((item) => ({
      rule: item['rule'] as RuleDefinition['rule'],
      ...(item['limits'] !== undefined ? { limits: item['limits'] as NonNullable<RuleDefinition['limits']> } : {}),
    }));
  }

  private async getHeadAt(storeId: string, ruleId: string, revision: number): Promise<RuleHead> {
    const head = await this.getHead(storeId, ruleId);
    if (head.revision !== revision) {
      throw this.revisionConflict(ruleId);
    }
    return head;
  }

  private revisionConflict(ruleId: string): ServiceError {
    return new ServiceError('REVISION_CONFLICT', `Rule "${ruleId}" changed since it was read. Read it again and retry`);
  }

  private replaceHead(storeId: string, head: RuleHead, fromRevision: number): TransactItems[number] {
    return {
      Put: {
        TableName: this.tables.rules,
        Item: { ...keys.ruleHead(storeId, head.ruleId), ...head },
        ConditionExpression: 'revision = :revision',
        ExpressionAttributeValues: { ':revision': fromRevision },
      },
    };
  }

  private putVersion(storeId: string, version: RuleVersion): TransactItems[number] {
    return {
      Put: {
        TableName: this.tables.rules,
        Item: { ...keys.ruleVersion(storeId, version.rule.id, version.version), ...version },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  private bumpLiveMarker(storeId: string): TransactItems[number] {
    return {
      Update: {
        TableName: this.tables.rules,
        Key: keys.liveMarker(storeId),
        UpdateExpression: 'ADD version :one',
        ExpressionAttributeValues: { ':one': 1 },
      },
    };
  }

  /** Runs a transaction. Clashes with another one are retried, since the SDK does not do so. */
  private async write(TransactItems: TransactItems, onConditionFailed: () => Error): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.db.send(new TransactWriteCommand({ TransactItems }));
        return;
      } catch (error) {
        if (!(error instanceof TransactionCanceledException)) {
          throw error;
        }
        const reasons = error.CancellationReasons?.map(({ Code }) => Code) ?? [];
        if (reasons.includes('ConditionalCheckFailed')) {
          throw onConditionFailed();
        }
        if (!reasons.includes('TransactionConflict') || attempt === MAX_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * 2 ** attempt));
      }
    }
  }

  private async queryAll(PK: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.tables.rules,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: { ':pk': PK },
          ConsistentRead: true,
          ...(ExclusiveStartKey !== undefined ? { ExclusiveStartKey } : {}),
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey !== undefined);
    return items;
  }
}

/**
 * Keeps the live rules in memory. Each call reads one small marker, and the rules
 * themselves are loaded again only when a publish or pause has moved it.
 */
export class LiveRulesCache {
  private readonly stores = new Map<string, LiveRules>();

  constructor(private readonly rules: RuleStore) {}

  async get(storeId: string): Promise<readonly RuleDefinition[]> {
    // The marker is read first. A publish in between then only causes one more reload
    const version = await this.rules.getLiveVersion(storeId);
    const cached = this.stores.get(storeId);
    if (cached?.version === version) {
      return cached.definitions;
    }
    const definitions = await this.rules.getLiveDefinitions(storeId);
    this.stores.set(storeId, { version, definitions });
    return definitions;
  }
}
