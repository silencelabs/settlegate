import type { SchemaVerificationResult } from '../core/engine.js';

export interface SchemaVerifierOptions {
  requiredKeys: string[];
  allowEmptyArray?: boolean;
  unwrapMcpContent?: boolean;
}

function getByPath(obj: unknown, path: string): unknown {
  if (obj === null || typeof obj !== 'object') {
    return undefined;
  }
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function extractMcpPayload(result: unknown): unknown {
  if (result === null || typeof result !== 'object') {
    return result;
  }
  const record = result as Record<string, unknown>;
  if (record.structuredContent !== undefined) {
    return record.structuredContent;
  }
  if (Array.isArray(record.content)) {
    const textItem = record.content.find(
      (item): item is { type: string; text: string } =>
        item !== null &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).type === 'text' &&
        typeof (item as Record<string, unknown>).text === 'string',
    );
    if (textItem) {
      try {
        return JSON.parse(textItem.text);
      } catch {
        return textItem.text;
      }
    }
  }
  return result;
}

export function createSchemaVerifier(options: SchemaVerifierOptions) {
  const allowEmptyArray = options.allowEmptyArray ?? false;
  const unwrapMcpContent = options.unwrapMcpContent ?? true;

  return function verifyResult(input: {
    opId: string;
    result: unknown;
    receipt: unknown;
  }): SchemaVerificationResult {
    const candidate = unwrapMcpContent
      ? extractMcpPayload(input.result)
      : input.result;

    if (candidate === null || candidate === undefined) {
      return {
        usable_result: 'INDETERMINATE',
        reason: 'Result payload is null or undefined',
      };
    }

    if (typeof candidate === 'string' && candidate.trim().length === 0) {
      return {
        usable_result: 'FAIL',
        reason: 'Result payload is an empty string',
      };
    }

    if (Array.isArray(candidate) && candidate.length === 0 && !allowEmptyArray) {
      return {
        usable_result: 'FAIL',
        reason: 'Result payload is an empty array',
      };
    }

    for (const keyPath of options.requiredKeys) {
      const value = getByPath(candidate, keyPath);
      if (value === undefined || value === null) {
        return {
          usable_result: 'FAIL',
          reason: `Missing required field: ${keyPath}`,
        };
      }
      if (typeof value === 'string' && value.trim().length === 0) {
        return {
          usable_result: 'FAIL',
          reason: `Required field is empty: ${keyPath}`,
        };
      }
    }

    return { usable_result: 'PASS' };
  };
}
