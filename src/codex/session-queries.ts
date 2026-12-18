export const codexProjectQuery = /^\/codex-sessions[ \t]+([a-z0-9][a-z0-9_-]{0,39})(?:[ \t]+([^\r\n]{1,120}))?$/u;
export const codexAliasQuery = /^\/codex-session\s+([a-z0-9][a-z0-9_-]{0,39})$/u;
export const codexLiveQuery = /^\/codex-live[ \t]+([a-z0-9][a-z0-9_-]{0,39})$/u;
export const codexThreadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const codexIdQuery = /^\/codex-session-id[ \t]+([0-9a-fA-F-]{36})$/u;

export function isCodexSessionQuery(text: string): boolean {
  const id = codexIdQuery.exec(text)?.[1];
  return !/[\r\n]/u.test(text) && (text === '/codex-sessions' || codexProjectQuery.test(text) ||
    codexAliasQuery.test(text) || codexLiveQuery.test(text) || (id !== undefined && codexThreadId.test(id)));
}
