// Each plugin instance shares one request between adapter discovery and settings polling.
const catalogs = new WeakMap();

export function invalidateCatalog(config) {
  catalogs.delete(config);
}

export async function readCatalog(config, { scope, maxAge = 60000, cachedOnly = false } = {}) {
  let entry = catalogs.get(config);
  if (!entry || (scope !== undefined && entry.scope !== undefined && entry.scope !== scope)) {
    entry = {};
    catalogs.set(config, entry);
  }
  if (scope !== undefined) entry.scope = scope;
  if (entry.value && Date.now() - entry.at < maxAge) return entry.value;
  if (cachedOnly) return entry.value || null;
  if (entry.pending) return entry.pending;
  if (entry.error && Date.now() - entry.failedAt < 2000) throw entry.error;
  entry.pending = (async () => {
    const res = await fetch(config.baseUrl + '/pi/v1/models', {
      headers: { authorization: 'Bearer ' + config.apiKey }, signal: AbortSignal.timeout(65000),
    });
    if (!res.ok) throw new Error('Muse catalog HTTP ' + res.status);
    const data = await res.json();
    const models = data?.available_models;
    if (!Array.isArray(models) || !models.length || models.some(m => typeof m?.id !== 'string' || !m.id.trim())) {
      throw new Error('Invalid Muse model catalog');
    }
    entry.value = { selected: data.selected_model || models[0].id, models };
    entry.at = Date.now();
    entry.error = null;
    return entry.value;
  })();
  try { return await entry.pending; }
  catch (error) { entry.error = error; entry.failedAt = Date.now(); throw error; }
  finally { entry.pending = null; }
}
