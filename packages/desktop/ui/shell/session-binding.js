// Capture a copy: later overview frames can reuse the tab with a new agent.
export function sessionBinding(child) {
  return { target: { ...child.target }, id: child.id, sessionId: child.sessionId, conversationId: child.conversationId };
}

export function sameBinding(a, b) {
  const sameTarget = a.target && Object.keys({ ...a.target, ...b.target }).every((key) => a.target[key] === b.target[key]);
  return sameTarget && a.id === b.id && a.sessionId === b.sessionId && a.conversationId === b.conversationId;
}
