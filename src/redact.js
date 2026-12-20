// Redact before truncating: a boundary can otherwise remove the field name.
export function redact(text, key) {
  let value = String(text ?? '');
  if (key) value = value.replaceAll(key, '<redacted>');
  return value
    .replace(/m2a_[A-Za-z0-9_-]+/g, 'm2a_<redacted>')
    .replace(/((?:__Host-hatch_one_tap|hatch_[a-z_]+|cookies?|authorization|MUSE2API_KEY|x-api-key|api_key|access_token|refresh_token|proxy-authorization|password)["']?\s*[=:]\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1<redacted>')
    .replace(/(https?:\/\/)[^\s\/@]+:[^\s\/@]+@/gi, '$1<redacted>@');
}
