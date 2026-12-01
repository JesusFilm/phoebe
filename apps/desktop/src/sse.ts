/** One frame off the stream: the `event:` name and the `data:` payload. */
export type SseFrame = { name: string; data: string };

/**
 * A feeder. Push decoded text in as it arrives, in whatever pieces it arrives
 * in; whole frames come out the far side. A frame with no `data:` line is
 * dropped, which is what a bare keepalive comment is.
 */
export function createSseReader(onFrame: (frame: SseFrame) => void): (chunk: string) => void {
  let buffered = "";
  let name = "message";
  const data: string[] = [];

  function dispatch(): void {
    if (data.length > 0) onFrame({ name, data: data.join("\n") });
    name = "message";
    data.length = 0;
  }

  function line(raw: string): void {
    if (raw === "") return dispatch();
    if (raw.startsWith(":")) return;
    const colon = raw.indexOf(":");
    const field = colon === -1 ? raw : raw.slice(0, colon);
    let value = colon === -1 ? "" : raw.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  }

  return (chunk) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const raw = buffered.slice(0, newline).replace(/\r$/, "");
      buffered = buffered.slice(newline + 1);
      line(raw);
      newline = buffered.indexOf("\n");
    }
  };
}
