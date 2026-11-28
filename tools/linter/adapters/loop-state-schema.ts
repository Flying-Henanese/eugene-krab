import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LintSeverity,
  type AdapterRunContext,
  type LinterAdapter,
  type LintMessage,
} from '../_linter/types.js';

interface JsonSchemaNode {
  type?: string;
  required?: readonly string[];
  additionalProperties?: boolean;
  properties?: Readonly<Record<string, JsonSchemaNode>>;
  enum?: readonly unknown[];
  minLength?: number;
  minimum?: number;
  minItems?: number;
  uniqueItems?: boolean;
  items?: JsonSchemaNode;
  format?: string;
}

const ISO_DATE_TIME_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate a parsed JSON value against the JSON Schema Draft 2020-12 subset
 * used by `.harness/loops/state.schema.json`.
 */
export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
  pointer = '$',
): string[] {
  const errors: string[] = [];

  if (schema.type !== undefined) {
    const validType =
      (schema.type === 'object' && isRecord(value)) ||
      (schema.type === 'array' && Array.isArray(value)) ||
      (schema.type === 'string' && typeof value === 'string') ||
      (schema.type === 'boolean' && typeof value === 'boolean') ||
      (schema.type === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (schema.type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (schema.type === 'null' && value === null);

    if (!validType) {
      errors.push(`${pointer}: expected type "${schema.type}"`);
      return errors;
    }
  }

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push(
      `${pointer}: value ${JSON.stringify(value)} must be one of ${JSON.stringify(schema.enum)}`,
    );
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer}: string length must be >= ${schema.minLength}`);
    }
    if (schema.format === 'date-time' && !ISO_DATE_TIME_REGEX.test(value)) {
      errors.push(`${pointer}: string "${value}" must be a valid ISO-8601 date-time`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${pointer}: number ${value} must be >= ${schema.minimum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer}: array must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i++) {
        const key = JSON.stringify(value[i]);
        if (seen.has(key)) {
          errors.push(`${pointer}[${i}]: duplicate item ${key} violates uniqueItems`);
        }
        seen.add(key);
      }
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(value[i], schema.items, `${pointer}[${i}]`));
      }
    }
  }

  if (isRecord(value)) {
    const props = schema.properties ?? {};
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value)) {
          errors.push(`${pointer}: missing required property "${reqKey}"`);
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          errors.push(`${pointer}.${key}: unexpected property (additionalProperties is false)`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value) {
        errors.push(...validateAgainstSchema(value[key], propSchema, `${pointer}.${key}`));
      }
    }
  }

  return errors;
}

/**
 * Validates `.harness/loops/state.schema.json` and any local operational
 * `.harness/loops/.state/*.json` files against it.
 */
export class LoopStateSchemaLinter implements LinterAdapter {
  readonly id = 'loop-state-schema';

  lint(context: AdapterRunContext): LintMessage[] {
    const code = context.definition.code;
    const schemaRelPath =
      typeof context.definition.options?.['schemaPath'] === 'string'
        ? context.definition.options['schemaPath']
        : '.harness/loops/state.schema.json';
    const rawStateSeverity = context.definition.options?.['stateSeverity'];
    const stateSeverity: LintSeverity =
      rawStateSeverity === LintSeverity.WARNING ||
      rawStateSeverity === LintSeverity.ADVICE ||
      rawStateSeverity === LintSeverity.ERROR
        ? rawStateSeverity
        : LintSeverity.ERROR;
    const schemaAbsPath = join(context.repoRoot, schemaRelPath);
    const messages: LintMessage[] = [];

    if (!existsSync(schemaAbsPath)) {
      messages.push({
        path: schemaRelPath,
        line: null,
        char: null,
        code,
        severity: LintSeverity.ERROR,
        name: 'loop-schema-missing',
        description:
          `Loop state schema "${schemaRelPath}" is missing. ` +
          'Remediation: Restore `.harness/loops/state.schema.json` as documented in `.harness/loops/README.md`.',
      });
      return messages;
    }

    let parsedSchema: unknown;
    try {
      parsedSchema = JSON.parse(readFileSync(schemaAbsPath, 'utf8'));
    } catch (error) {
      messages.push({
        path: schemaRelPath,
        line: 1,
        char: 1,
        code,
        severity: LintSeverity.ERROR,
        name: 'loop-schema-invalid-json',
        description:
          `Invalid JSON in "${schemaRelPath}": ${error instanceof Error ? error.message : String(error)}. ` +
          'Remediation: Fix JSON syntax in `.harness/loops/state.schema.json`.',
      });
      return messages;
    }

    if (!isRecord(parsedSchema) || parsedSchema['type'] !== 'object' || !isRecord(parsedSchema['properties'])) {
      messages.push({
        path: schemaRelPath,
        line: 1,
        char: 1,
        code,
        severity: LintSeverity.ERROR,
        name: 'loop-schema-malformed',
        description:
          `Loop schema "${schemaRelPath}" must be a JSON Schema object definition with \`properties\`. ` +
          'Remediation: Ensure top-level `type: "object"` and `properties` are declared.',
      });
      return messages;
    }

    const schemaNode = parsedSchema as unknown as JsonSchemaNode;

    for (const relPath of context.files) {
      if (relPath === schemaRelPath) {
        continue;
      }
      const absPath = join(context.repoRoot, relPath);
      if (!existsSync(absPath)) {
        continue;
      }

      let parsedState: unknown;
      try {
        parsedState = JSON.parse(readFileSync(absPath, 'utf8'));
      } catch (error) {
        messages.push({
          path: relPath,
          line: 1,
          char: 1,
          code,
          severity: stateSeverity,
          name: 'loop-state-invalid-json',
          description:
            `Loop state file is not valid JSON: ${error instanceof Error ? error.message : String(error)}. ` +
            'Remediation: Repair or remove the corrupted state file under `.harness/loops/.state/`.',
        });
        continue;
      }

      const validationErrors = validateAgainstSchema(parsedState, schemaNode);
      for (const err of validationErrors) {
        messages.push({
          path: relPath,
          line: 1,
          char: 1,
          code,
          severity: stateSeverity,
          name: 'loop-state-schema-violation',
          description:
            `Loop state violates \`${schemaRelPath}\`: ${err}. ` +
            'Remediation: Update the state file to match `.harness/loops/state.schema.json` (see `.harness/loops/README.md`).',
        });
      }
    }

    return messages;
  }
}
