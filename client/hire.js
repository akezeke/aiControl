// Who a project can hire: Claude, then Codex. Several Claude accounts are one choice holding them as `accounts`, the
// one it last used first (`last`). One account keeps plain "Claude", started where the server picks. With Code Mode on
// (features.claudeCodeMode), Claude also comes without it, as Codex comes with Approve for me. Pure; every new-agent
// control shares it.
export function hireChoices(snapshot, cwd) {
  const accounts = snapshot?.claudeAccounts || [''], claudes = [{ provider: 'claude', label: 'Claude', name: 'Claude Code' },
    ...snapshot?.features?.claudeCodeMode ? [{ provider: 'claude', label: 'Claude · Code Mode off', name: 'Claude Code · Code Mode off', codeModeOff: true }] : []], others = [{ provider: 'codex', label: 'Codex', name: 'Codex' },
    ...snapshot?.features?.codexApprovalReview ? [{ provider: 'codex', label: 'Codex · Approve for me', name: 'Codex · Approve for me', approveForMe: true }] : [],
    ...snapshot?.features?.opencode ? [{ provider: 'opencode', label: 'OpenCode', name: 'OpenCode' }] : []];
  if (accounts.length < 2) return [...claudes, ...others];
  const latest = (snapshot.sessions || []).filter(s => s.provider === 'claude' && s.cwd === cwd && !s.parentId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const last = accounts.includes(latest?.account) ? latest.account : null, order = last === null ? accounts : [last, ...accounts.filter(account => account !== last)];
  return [...claudes.map(claude => ({ ...claude, accounts: order.map(account => ({ provider: 'claude', account, label: account || 'Default', name: account ? `${claude.name} · ${account}` : claude.name, last: account === last, ...claude.codeModeOff && { codeModeOff: true } })) })), ...others];
}
