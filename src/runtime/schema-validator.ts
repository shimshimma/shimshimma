// lib/shims/schema-validator.ts
// Zero-dependency JSON Schema validator for manifest.tasks[].input_schema.
// Applies declared defaults, enforces required keys, additionalProperties: false,
// primitive/collection types, enum membership, and string/number/array bounds.

export type SchemaValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; field_path: string; message: string };

interface JsonSchemaProperty {
  type?: string | string[];
  default?: unknown;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function validateTaskInputs(
  schema: Record<string, unknown> | undefined,
  rawInputs: Record<string, unknown>,
): SchemaValidationResult {
  const value: Record<string, unknown> = { ...rawInputs };
  if (!schema || !isPlainObject(schema)) {
    return { ok: true, value };
  }

  const properties = isPlainObject(schema.properties)
    ? (schema.properties as Record<string, JsonSchemaProperty>)
    : {};

  // 1. Apply defaults for omitted fields (cloned so callers cannot mutate cached manifests)
  for (const [key, rawProp] of Object.entries(properties)) {
    if (isPlainObject(rawProp) && value[key] === undefined && rawProp.default !== undefined) {
      value[key] =
        typeof rawProp.default === "object" && rawProp.default !== null
          ? structuredClone(rawProp.default)
          : rawProp.default;
    }
  }

  // 2. Enforce required fields
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const reqKey of required) {
    if (typeof reqKey !== "string") continue;
    const v = value[reqKey];
    if (v === undefined || v === null) {
      return {
        ok: false,
        field_path: reqKey,
        message: `Missing required input '${reqKey}'`,
      };
    }
  }

  // 3. Enforce additionalProperties: false
  if (schema.additionalProperties === false) {
    const allowedKeys = Object.keys(properties);
    const allowedSet = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
      if (!allowedSet.has(key)) {
        const list = allowedKeys.length > 0 ? allowedKeys.join(", ") : "(none)";
        return {
          ok: false,
          field_path: key,
          message: `Unknown input '${key}'. Allowed inputs: ${list}`,
        };
      }
    }
  }

  // 4. Validate each present property against declared constraints
  for (const [key, rawProp] of Object.entries(properties)) {
    const v = value[key];
    if (v === undefined || !isPlainObject(rawProp)) continue;

    if (rawProp.type !== undefined) {
      const types = Array.isArray(rawProp.type) ? rawProp.type : [rawProp.type];
      const okType = types.some((t) => typeof t === "string" && matchesType(v, t));
      if (!okType) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' must be of type ${types.join(" | ")}`,
        };
      }
    }

    if (Array.isArray(rawProp.enum) && !rawProp.enum.some((e) => Object.is(e, v))) {
      return {
        ok: false,
        field_path: key,
        message: `Input '${key}' must be one of: ${rawProp.enum.map(String).join(", ")}`,
      };
    }

    if (typeof v === "string") {
      if (typeof rawProp.minLength === "number" && v.length < rawProp.minLength) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' length ${v.length} is shorter than minimum ${rawProp.minLength}`,
        };
      }
      if (typeof rawProp.maxLength === "number" && v.length > rawProp.maxLength) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' length ${v.length} exceeds maximum ${rawProp.maxLength}`,
        };
      }
    }

    if (typeof v === "number" && Number.isFinite(v)) {
      if (typeof rawProp.minimum === "number" && v < rawProp.minimum) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' value ${v} is below minimum ${rawProp.minimum}`,
        };
      }
      if (typeof rawProp.maximum === "number" && v > rawProp.maximum) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' value ${v} exceeds maximum ${rawProp.maximum}`,
        };
      }
    }

    if (Array.isArray(v)) {
      if (typeof rawProp.minItems === "number" && v.length < rawProp.minItems) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' must contain at least ${rawProp.minItems} item(s)`,
        };
      }
      if (typeof rawProp.maxItems === "number" && v.length > rawProp.maxItems) {
        return {
          ok: false,
          field_path: key,
          message: `Input '${key}' exceeds maximum ${rawProp.maxItems} item(s)`,
        };
      }
    }
  }

  return { ok: true, value };
}
