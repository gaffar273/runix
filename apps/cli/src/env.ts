// Shared by the standalone CLI and the dashboard. No interpolation or shell evaluation.
export function parseVariables(input: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const fail = () => new Error("Invalid .env entry on line " + (i + 1));
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || match[1].length > 256 || Object.hasOwn(result, match[1]) ||
        ["__proto__", "constructor", "prototype"].includes(match[1])) throw fail();
    let value = match[2];
    const quote = value[0];
    if (quote === "'" || quote === '"') {
      let text = "";
      let cursor = 1;
      for (;;) {
        if (cursor === value.length) {
          if (i + 1 === lines.length) throw fail();
          text += "\n";
          value = lines[++i];
          cursor = 0;
          continue;
        }
        const char = value[cursor++];
        if (char === quote) break;
        if (char === "\\" && quote === '"' && cursor < value.length) {
          const next = value[cursor++];
          text += next === "n" ? "\n" : next === "r" ? "\r" : next === '"' || next === "\\" ? next : "\\" + next;
        } else text += char;
      }
      if (!/^\s*(?:#.*)?$/.test(value.slice(cursor))) throw fail();
      value = text;
    } else value = value.split("#", 1)[0].trim();
    if (value.includes("\0")) throw fail();
    result[match[1]] = value;
  }
  if (!Object.keys(result).length) throw new Error("No variables found");
  return result;
}
