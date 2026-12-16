/** Reads both GitHub environment-file encodings, keeping the last value per key. */
export function parseGitHubOutput(
  text: string,
): Readonly<Record<string, string>> {
  const lines = text.split(/\r?\n/);
  const values = new Map<string, string>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line === "") continue;
    const header = /^([A-Za-z_][A-Za-z0-9_]*)(=|<<)(.*)$/.exec(line);
    if (header === null) throw new Error("Invalid GitHub output header");
    const name = header[1]!;
    const separator = header[2];
    const value = header[3]!;
    if (separator === "=") {
      values.set(name, value);
      continue;
    }
    const end = value === "" ? -1 : lines.indexOf(value, index + 1);
    if (end < 0) throw new Error(`Missing GitHub output delimiter for ${name}`);
    values.set(name, lines.slice(index + 1, end).join("\n"));
    index = end;
  }
  return Object.freeze(Object.fromEntries(values));
}
