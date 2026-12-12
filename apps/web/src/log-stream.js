// Each JSON packet is a single SSE data field. Network chunks can split a UTF-8
// character or contain many packets; decoding happens in openLogStream.
export async function consumeLogs(reader, receive) {
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let end;
      while ((end = pending.indexOf("\n\n")) !== -1) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = frame.split("\n").find(line => line.startsWith("data: "));
        if (!data) continue;
        if (frame.startsWith("event: end")) {
          receive({ done: data.slice(6) });
          return;
        }
        receive(JSON.parse(data.slice(6)));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function severity(text) {
  if (/\b(error|failed|fatal|panic|exception|failure)\b/i.test(text)) return "error";
  return /\b(warn|warning|deprecated|cancelled)\b/i.test(text) ? "warn" : "info";
}

export function buildRows(text, start) {
  return text.split(/\r?\n/).filter(Boolean).map(line => {
    const match = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] /.exec(line);
    return { time: Date.parse(match?.[1] || start), approximate: !match, source: "build",
      level: severity(line), text: line.slice(match?.[0].length || 0) };
  });
}

export function formatRow(row) {
  const date = Number.isFinite(row.time) ? new Date(row.time).toISOString() : "";
  return [date && (row.approximate ? "~" : "") + date, row.source, row.level, row.status, row.method, row.text,
    row.latency != null && row.latency + " ms"].filter(Boolean).join("  ");
}

export function filterRows(rows, query, level, source, status) {
  const needle = query.trim().toLowerCase();
  return rows.filter(row => (!level || row.level === level) && (!source || row.source === source) &&
    (!status || Math.floor(row.status / 100) === Number(status)) &&
    (!needle || formatRow(row).toLowerCase().includes(needle)));
}
