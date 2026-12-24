import {
  CreateTableCommand,
  ResourceInUseException,
  type CreateTableCommandInput,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

export interface TableNames {
  /** Rule definitions. The checkout side only ever reads it. */
  readonly rules: string;
  /** Counters. Kept apart so that access to the two can differ. */
  readonly usage: string;
}

/** Every key starts with the store, so one store can never read another's items. */
export const keys = {
  /** One item per rule, all in one partition so that a query lists them. */
  ruleHead: (storeId: string, ruleId: string) => ({ PK: `STORE#${storeId}#RULES`, SK: `RULE#${ruleId}` }),
  ruleVersion: (storeId: string, ruleId: string, version: number) => ({
    PK: `STORE#${storeId}#RULE#${ruleId}`,
    SK: `V#${String(version).padStart(7, '0')}`,
  }),
  liveRule: (storeId: string, ruleId: string) => ({ PK: `STORE#${storeId}#LIVE`, SK: `RULE#${ruleId}` }),
  liveMarker: (storeId: string) => ({ PK: `STORE#${storeId}#LIVE_VERSION`, SK: 'HEAD' }),
  ruleTotal: (storeId: string, ruleId: string) => ({ PK: `STORE#${storeId}#USAGE#${ruleId}`, SK: 'TOTAL' }),
  customerUse: (storeId: string, customerId: string, ruleId: string) => ({
    PK: `STORE#${storeId}#CUSTOMER#${customerId}`,
    SK: `RULE#${ruleId}`,
  }),
} as const;

function tableDefinition(TableName: string): CreateTableCommandInput {
  return {
    TableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'PK', AttributeType: 'S' },
      { AttributeName: 'SK', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'PK', KeyType: 'HASH' },
      { AttributeName: 'SK', KeyType: 'RANGE' },
    ],
  };
}

/** Creates the tables in a local DynamoDB. Deployed tables will come from the infrastructure code. */
export async function createLocalTables(client: DynamoDBClient, tables: TableNames): Promise<void> {
  for (const name of [tables.rules, tables.usage]) {
    try {
      await client.send(new CreateTableCommand(tableDefinition(name)));
    } catch (error) {
      if (!(error instanceof ResourceInUseException)) {
        throw error;
      }
    }
  }
}
