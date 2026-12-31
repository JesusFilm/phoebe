import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { connect } from "node:net";
import { RELAY_TARGETS, type RelayPorts, type UnitRelay } from "../execution-backend.ts";
import { cut, join } from "./join.ts";
import {
  bodyOf,
  CALL_HEADER,
  CALL_PATH,
  errorOf,
  readFrames,
  RELAY_PATH,
  sendFrame,
  ToEngine,
  ToRunner,
  type ArrivedCall,
  type Listen,
  type Listening,
} from "./protocol.ts";

/**
 * Have the runner open a loopback port for each of `targets`, and join each
 * call that arrives there to its target on the engine's own loopback. The
 * runner only says at which of its ports a call arrived. Which target that
 * port stands for is known here alone.
 */
export function openRelay(
  session: ClientHttp2Session,
  targets: RelayPorts,
  connectionLost: () => Error,
): Promise<UnitRelay> {
  const relayed = RELAY_TARGETS.flatMap((target) => {
    const port = targets[target];
    return port === undefined ? [] : [{ target, port }];
  });

  return new Promise((resolve, reject) => {
    if (session.destroyed) return reject(connectionLost());
    const stream = session.request({ ":method": "POST", ":path": RELAY_PATH });
    const calls = new Set<ClientHttp2Stream>();
    let closing = false;
    const closed = new Promise<void>((done) => stream.on("close", done));

    const cutCalls = (): void => {
      closing = true;
      for (const call of calls) cut(call);
    };
    const relay = (ports: readonly number[]): UnitRelay => ({
      ports: Object.fromEntries(relayed.map(({ target }, index) => [target, ports[index]])),
      close: () => {
        cutCalls();
        stream.end();
        return closed;
      },
    });
    const joinToTarget = ({ id, portIndex }: ArrivedCall): void => {
      const port = relayed[portIndex]?.port;
      if (port === undefined || closing) return;
      const call = session.request({
        ":method": "POST",
        ":path": CALL_PATH,
        [CALL_HEADER]: id,
      });
      calls.add(call);
      call.on("close", () => calls.delete(call));
      join(call, connect({ host: "127.0.0.1", port, allowHalfOpen: true, noDelay: true }));
    };

    stream.on("error", () => {});
    stream.on("close", () => {
      cutCalls();
      reject(connectionLost());
    });
    readFrames(stream, (frame) => {
      if (frame.type === ToEngine.call) joinToTarget(bodyOf<ArrivedCall>(frame));
      else if (frame.type === ToEngine.listening) resolve(relay(bodyOf<Listening>(frame).ports));
      else if (frame.type === ToEngine.refused) {
        reject(errorOf(frame));
        stream.end();
      }
    });
    const listen: Listen = { count: relayed.length };
    sendFrame(stream, ToRunner.listen, 0, JSON.stringify(listen));
  });
}
