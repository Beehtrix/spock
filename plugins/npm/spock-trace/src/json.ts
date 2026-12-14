/**
 * JSON serialization that keeps the sign of `-0`.
 *
 * `JSON.stringify(-0)` is `"0"`, but spock keeps signed zeros as distinct bit
 * patterns in every float format, so a trace that holds `-0` would be checked
 * against a spec that expects `0.0` and report a false match (or a false
 * divergence the other way round). Every trace line and drive response is
 * serialized here instead.
 *
 * The output is otherwise the same as `JSON.stringify`: keys keep their order,
 * `undefined` properties are dropped, and non-finite numbers become `null`.
 */
export function stringify(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "number":
      return Object.is(value, -0) ? "-0" : JSON.stringify(value);
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "bigint":
      throw new TypeError("spock-trace: a bigint cannot be serialized to a spock trace");
    case "function":
    case "symbol":
    case "undefined":
      return "null";
    default:
      break;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringify(item)).join(",")}]`;
  }
  const withJson = value as { toJSON?: () => unknown };
  if (typeof withJson.toJSON === "function") {
    return stringify(withJson.toJSON());
  }
  const object = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(object)) {
    const item = object[key];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${stringify(item)}`);
  }
  return `{${parts.join(",")}}`;
}
