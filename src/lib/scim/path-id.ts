/**
 * A SCIM path id is an opaque string resolved through text columns, so only a
 * NUL byte can never name a row: Postgres refuses it in a text parameter
 * (22021) and the route would answer 500. Routes answer SCIM 404 instead.
 */
export function hasNulByte(id: string): boolean {
  return id.includes("\0");
}
