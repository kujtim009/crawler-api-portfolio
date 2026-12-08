/** Remove authenticated URLs and Decodo secrets from diagnostics and API errors. */
export function redact(text: string): string {
  let safe = text.replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@');
  for (const value of [process.env.DECODO_USER, process.env.DECODO_PWD]) {
    if (!value) continue;
    for (const secret of [value, encodeURIComponent(value)]) safe = safe.split(secret).join('[redacted]');
  }
  return safe;
}
