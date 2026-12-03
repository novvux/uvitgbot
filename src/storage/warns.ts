const WARN_PREFIX = "warn";

function warnKey(chatId: number, userId: number): string {
  return `${WARN_PREFIX}:${chatId}:${userId}`;
}

/** All recorded warning reasons for a user, oldest first. */
export async function getWarns(
  env: { MODERATION: KVNamespace },
  chatId: number,
  userId: number,
): Promise<string[]> {
  const raw = await env.MODERATION.get(warnKey(chatId, userId));
  return raw ? (JSON.parse(raw) as string[]) : [];
}

/** Append a warning, keeping at most the last 10 reasons. Returns the new list. */
export async function addWarn(
  env: { MODERATION: KVNamespace },
  chatId: number,
  userId: number,
  reason: string,
): Promise<string[]> {
  const warns = await getWarns(env, chatId, userId);
  warns.push(reason);
  if (warns.length > 10) warns.splice(0, warns.length - 10);
  await env.MODERATION.put(warnKey(chatId, userId), JSON.stringify(warns));
  return warns;
}

/** Clear a user's warnings (e.g. after an automatic mute). */
export async function resetWarns(
  env: { MODERATION: KVNamespace },
  chatId: number,
  userId: number,
): Promise<void> {
  await env.MODERATION.delete(warnKey(chatId, userId));
}
