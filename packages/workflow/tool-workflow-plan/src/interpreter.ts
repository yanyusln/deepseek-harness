/**
 * Fixed serial interpreter compiled by `compile.ts`. It is plain JavaScript
 * text for the workflow guest: it reads JSON `args`, calls `agent()` in order,
 * and never reaches Node, FS, network, timers, or the host signal.
 */
export const INTERPRETER_SCRIPT = String.raw`
function fill(template, data) {
  return template.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_, key) => {
    if (!Object.prototype.hasOwnProperty.call(data, key) || data[key] === undefined) {
      throw new Error('Missing template input: ' + key)
    }
    return typeof data[key] === 'string' ? data[key] : JSON.stringify(data[key])
  })
}
async function runNode(node, inputs) {
  const prompt = fill(node.promptTemplate, { ...node.slots, ...inputs })
  const opts = { label: node.label ?? node.id }
  if (node.phase !== undefined) opts.phase = node.phase
  if (node.model !== undefined) opts.model = node.model
  if (node.provider !== undefined) opts.provider = node.provider
  if (node.outputSchema !== undefined) opts.schema = node.outputSchema
  const policy = node.onError ?? 'abort'
  const maxRetries = node.maxRetries ?? 1
  let attempt = 0
  while (true) {
    let value
    try {
      value = await agent(prompt, opts)
      if (value === null) throw new Error('child agent returned null')
      return value
    } catch (error) {
      if (policy === 'skip') return null
      if (policy !== 'retry') throw error
      attempt += 1
      if (attempt > maxRetries) throw error
    }
  }
}
const results = {}
function inputsFor(node) {
  const inputs = {}
  for (const binding of node.inputs ?? []) {
    inputs[binding.as] = results[binding.from]?.[binding.as]
  }
  return inputs
}
async function runWave(nodes) {
  if (args.concurrency !== 'parallel') {
    for (const node of nodes) {
      if (node.phase !== undefined) phase(node.phase)
      results[node.id] = await runNode(node, inputsFor(node))
    }
    return
  }
  for (const node of nodes) if (node.phase !== undefined) phase(node.phase)
  const settled = await parallel(nodes.map((node) => async () => {
    try {
      return { ok: true, value: await runNode(node, inputsFor(node)) }
    } catch (error) {
      return { ok: false, error }
    }
  }))
  for (const item of settled) if (!item.ok) throw item.error
  nodes.forEach((node, index) => { results[node.id] = settled[index].value })
}
if (args.concurrency === 'parallel') {
  const nodesById = Object.fromEntries(args.nodes.map((node) => [node.id, node]))
  for (const wave of args.waves) await runWave(wave.map((id) => nodesById[id]))
} else {
  await runWave(args.nodes)
}
return Object.fromEntries(args.emit.map((key) => [key, results[key]]))
`
