/** An object with one key, or with none when the value is missing or empty. For a spread. */
export function given<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value ? { [key]: value } : {}) as { [P in K]?: V }
}
