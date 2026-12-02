import { coreClient } from './client';

const active = new Map<string, Promise<void>>();

/** Refresh local facts when a project opens; provider execution is never started here. */
export function projectMemory(projectId: string) {
  if (!projectId || active.has(projectId)) return active.get(projectId);
  const pending = (async () => {
    const identity = coreClient.identity() || await coreClient.loadIdentity();
    if (identity.core_engine !== 'go') return;
    const owner = 'project-memory:' + projectId;
    if (coreClient.uncertainCommands(owner).length) return;
    await coreClient.command('memory.refresh', {project_id: projectId}, undefined, owner);
    const context = await coreClient.request('v2/memory-context?' + new URLSearchParams({project_id: projectId, topic: '', limit: '6'}));
    window.dispatchEvent(new CustomEvent('workdesk-project-memory', {detail: {projectId, context}}));
  })().catch(error => {
    window.dispatchEvent(new CustomEvent('workdesk-project-memory', {detail: {projectId, error: error.message}}));
  }).finally(() => active.delete(projectId));
  active.set(projectId, pending);
  return pending;
}
