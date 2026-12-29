export const productionCatalogOwner = {
  id: "openbot-production-catalog",
  identityKey: "openbot-production-catalog",
  email: "catalog@openbot.run",
  name: "OpenBot",
  avatarUrl: "https://openbot.run/icon-192x192.png",
} as const;

function sql(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function catalogOwnerSql(now: number): string {
  const { id, identityKey, email, name, avatarUrl } = productionCatalogOwner;
  return `INSERT INTO users(id, identity_key, email, name, avatar_url, created_at, updated_at) VALUES (${sql(id)}, ${sql(identityKey)}, ${sql(email)}, ${sql(name)}, ${sql(avatarUrl)}, ${now}, ${now}) ON CONFLICT(id) DO UPDATE SET identity_key = excluded.identity_key, email = excluded.email, name = excluded.name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at;`;
}

export function catalogOwnerProfileSql(): string {
  const { id, name, avatarUrl } = productionCatalogOwner;
  return `INSERT INTO apps_user_profiles(user_id, name, avatar_url) VALUES (${sql(id)}, ${sql(name)}, ${sql(avatarUrl)}) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url;`;
}
