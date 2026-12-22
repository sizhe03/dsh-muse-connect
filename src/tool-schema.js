// Convert DSH tool JSON Schemas to Muse device commands (`commands_v2`).
// Muse keeps string/number/boolean argument types; arrays and objects travel as JSON strings.

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,96}$/;

function schemaTypes(schema) {
  const raw = schema?.type;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter(t => t !== 'null');
}

function museType(schema) {
  const types = schemaTypes(schema);
  if (types.length === 1) {
    const t = types[0];
    if (t === 'integer') return 'number';
    if (t === 'string' || t === 'number' || t === 'boolean') return t;
    return 'string'; // array, object and unknown shapes are JSON-encoded
  }
  return 'string';
}

function clamp(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max);
}

export function encodeToolName(name) {
  return SAFE_NAME.test(name) ? name : 'dsh_tool_' + Buffer.from(name, 'utf8').toString('hex').slice(0, 32);
}

/**
 * @param {Array<{name:string,description?:string,parameters?:object,timeoutMs?:number}>} tools
 * @param {{timeoutMs?:number}} [opts]
 */
export function toolsToCommands(tools = [], opts = {}) {
  const commands = {};
  const entries = new Map();
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
    if (entries.has(encodeToolName(tool.name))) continue;
    const commandName = encodeToolName(tool.name);
    const schema = tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} };
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const required = {}, optional = {}, jsonFields = [];
    for (const [key, prop] of Object.entries(props)) {
      const p = prop && typeof prop === 'object' ? prop : {};
      const t = museType(p);
      const originalTypes = schemaTypes(p);
      let description = String(p.description ?? '');
      if ((originalTypes.includes('array') || originalTypes.includes('object')) && t === 'string') {
        jsonFields.push(key);
        description += ` (Pass a JSON-encoded ${originalTypes.join('|')}; schema: ${clamp(JSON.stringify(p), 500)})`;
      }
      (requiredSet.has(key) ? required : optional)[key] = { type: t, description: clamp(description, 1000) };
    }
    const configuredTimeout = Math.max(1000, Number(opts.timeoutMs) || 120000);
    const toolTimeout = Math.max(0, Number(tool.timeoutMs) || 0);
    // DSH tools may promote a long foreground command to a background job when their
    // own budget expires. The Muse gateway must wait longer than that tool budget so
    // the completed tool result is not rejected as stale_request at the boundary.
    const gatewayTimeout = toolTimeout > 0 ? Math.max(configuredTimeout, toolTimeout) + 15000 : configuredTimeout;
    commands[commandName] = {
      description: clamp(tool.description || `DSH tool ${tool.name}`, 1500),
      required, optional,
      timeout_ms: Math.max(1000, Math.min(600000, gatewayTimeout)),
    };
    entries.set(commandName, { originalName: tool.name, jsonFields, schema });
  }
  return { commands, entries };
}

/** Decode JSON-string arguments for array/object fields before handing the call to DSH. */
export function decodeToolArguments(commandName, params, entries) {
  const entry = entries.get(commandName);
  if (!entry) throw new Error(`unknown Muse device command: ${commandName}`);
  const args = params && typeof params === 'object' && !Array.isArray(params) ? { ...params } : {};
  for (const field of entry.jsonFields) {
    if (typeof args[field] !== 'string') continue;
    try { args[field] = JSON.parse(args[field]); }
    catch { throw new Error(`argument ${field} for ${entry.originalName} is not valid JSON`); }
  }
  return { name: entry.originalName, arguments: JSON.stringify(args) };
}

/**
 * Some DSH tools (pwsh, bash) promote a long foreground command to a background job
 * when their own timeoutMs expires. The Muse gateway expires a device request at about
 * 120 seconds, so a tool returning exactly at its 120-second default loses the result
 * as `stale_request`. For tools that advertise both timeoutMs and run_in_background,
 * return a background job id ten seconds before the gateway deadline instead of racing it.
 */
export function fitToolBudget(commandName, call, entries, gatewayTimeoutMs) {
  const entry = entries.get(commandName);
  const props = entry?.schema?.properties;
  if (!props || typeof props !== 'object' || !('timeoutMs' in props) || !('run_in_background' in props)) return call;
  let args;
  try { args = JSON.parse(call.arguments); } catch { return call; }
  if (!args || typeof args !== 'object' || Array.isArray(args) || args.run_in_background === true) return call;
  const gateway = Number(gatewayTimeoutMs) || 120000;
  const cap = Math.max(1000, Math.min(110000, gateway - 10000));
  if (args.timeoutMs === undefined) args.timeoutMs = cap;
  else if (Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > cap) args.timeoutMs = cap;
  return { ...call, arguments: JSON.stringify(args) };
}

export function toolCatalogForPrompt(tools = []) {
  return tools.filter(t => t && t.name).map(t => {
    const required = t.parameters?.required;
    const fields = Array.isArray(required) && required.length ? ' (required: ' + required.join(', ') + ')' : '';
    return `- ${encodeToolName(t.name)}: ${clamp(String(t.description || '').split('\n')[0], 180)}${fields}`;
  }).join('\n');
}
