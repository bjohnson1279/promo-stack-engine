import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { TableNames } from './tables.js';

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`The environment variable ${name} is not set`);
  }
  return value;
}

/** The database as the Lambda functions use it. A stuck call fails in time for a retry. */
export function connect(): { client: DynamoDBClient; tables: TableNames } {
  const endpoint = process.env['DYNAMODB_ENDPOINT'];
  return {
    client: new DynamoDBClient({
      maxAttempts: 3,
      requestHandler: { connectionTimeout: 1000, requestTimeout: 2000, throwOnRequestTimeout: true },
      // Only set in tests
      ...(endpoint !== undefined ? { endpoint } : {}),
    }),
    tables: { rules: requireEnv('RULES_TABLE'), usage: requireEnv('USAGE_TABLE') },
  };
}
