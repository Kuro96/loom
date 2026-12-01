const workerGuidance={
  'cooperative-answering':'Use cooperative-answering for the user-facing wording of the Loom execution report.',
  'asd-ste100-zh':'Use asd-ste100-zh to draft the English execution report and translate it into Chinese for loom_report.',
};
const workerSources=new Set(['user-dsh','user-agents','bundled']);

// The Agent is DSH's scope key. Leaving cwd unset omits project roots.
function skillView(ctx,agent,signal,scope=agent) {
  const registry=(agent && ctx.get('agentPresets')?.serviceFor(agent,'skills')) ?? ctx.get('skills');
  const lookup={scope,signal};
  const allowed=skill=>skill.invocation.modelInvocable && skill.source!=='project-dsh' && skill.source!=='project-agents';
  return {
    async list() {
      return registry ? (await registry.list(lookup)).filter(allowed).map(({name,description})=>({name,description})) : [];
    },
    async get(name) {
      const skill=await registry?.get(name,lookup);
      return skill && allowed(skill) && skill.content.trim() ? skill : undefined;
    },
  };
}

export async function listBusSkills(ctx,sessionId,signal) {
  const agent=sessionId && ctx.agents.get(sessionId);
  const presets=ctx.get('agentPresets');
  if(agent || !presets) return skillView(ctx,agent,signal).list();
  let preset;
  if(sessionId) {
    using observation=await ctx.get('sessionQuery').observeSession(sessionId);
    preset=observation.projections.values.agentPreset ?? undefined;
  }
  // Read the standing preset when the bus is cold or before its first session.
  await using lease=await presets.acquireScope(preset);
  return await skillView(ctx,undefined,signal,lease.key).list();
}

export async function loadBusSkills(agent,names,signal) {
  const view=skillView(agent.ctx,agent,signal),sections=[];
  for(const name of names) {
    const skill=await view.get(name);
    if(skill) sections.push(`${skill.name}\n\n${skill.content}`);
  }
  return sections.join('\n\n');
}

export async function loadWorkerGuidance(agent,signal) {
  const view=skillView(agent.ctx,agent,signal),sections=[];
  for(const [name,instruction] of Object.entries(workerGuidance)) {
    const skill=await view.get(name);
    if(skill && workerSources.has(skill.source)) sections.push(`${instruction}\n\n${skill.content}`);
  }
  return sections.length ? ['Apply these skills as writing guidance. Loom’s work, tool and approval rules govern actions.',...sections].join('\n\n') : '';
}
