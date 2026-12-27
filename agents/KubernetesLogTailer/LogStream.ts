import * as k8s from "@kubernetes/client-node";
import { PassThrough } from "stream";
import { StringDecoder } from "string_decoder";
import Logger from "./Logger";
import OTLPBatcher, { LogEntry } from "./OTLPBatcher";
import {
  LOG_RECOMBINE_ENABLED,
  LOG_RECOMBINE_FLUSH_MS,
  LOG_RECOMBINE_MAX_BYTES,
  SINCE_SECONDS_ON_START,
} from "./Config";

/*
 * Hard bound on a single unterminated log line (`carry` buffer). A container
 * writing gigabytes without a newline would otherwise grow `carry` until the
 * log tailer OOMs; once exceeded we emit the bounded prefix and discard the
 * remainder of that single line until the next newline.
 */
export const MAX_LINE_BYTES: number = Math.max(
  LOG_RECOMBINE_MAX_BYTES || 0,
  256 * 1024,
);

/*
 * Kubernetes pod log lines, when requested with timestamps=true, look like:
 *   2026-04-22T10:12:33.123456789Z Hello world
 * We split off the leading RFC3339Nano timestamp and the rest becomes the body.
 */
const TS_SPLIT_REGEX: RegExp = /^(\S+)\s/;
const UTC_TIMESTAMP: RegExp =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/;

/*
 * A line begins a new log record unless it starts with whitespace or a closing
 * bracket/brace/paren. Continuation lines — stack frames ("    at ..."), wrapped
 * structured output, trailing "}"/"]"/")" — are merged into the preceding
 * record. Mirrors the collector's `is_first_entry` expression
 * (`^[^\s}\)\]]`) so the API-mode tailer recombines the same way the DaemonSet
 * collector does.
 */
const FIRST_ENTRY_REGEX: RegExp = /^[^\s})\]]/;

export type StreamKey = string;

export const makeStreamKey: (args: {
  namespace: string;
  podUID: string;
  containerName: string;
}) => StreamKey = (args: {
  namespace: string;
  podUID: string;
  containerName: string;
}): StreamKey => {
  return `${args.namespace}/${args.podUID}/${args.containerName}`;
};

export type PodContext = {
  namespace: string;
  podName: string;
  podUID: string;
  containerName: string;
  nodeName: string;
  labels: Record<string, string>;
  serviceName: string;
};

type KubernetesLogClient = Pick<k8s.Log, "log">;

export class LogStream {
  private readonly key: StreamKey;
  private readonly context: PodContext;
  private readonly log: KubernetesLogClient;
  private readonly batcher: OTLPBatcher;
  /*
   * @kubernetes/client-node 2.x returns an AbortController for each streaming
   * request. Retaining the controller is what lets a pod deletion or process
   * shutdown tear down the underlying undici request immediately.
   */
  private activeRequest: AbortController | null = null;
  private stopped: boolean = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures: number = 0;
  private firstStart: boolean = true;
  private utcSecond: string = "";
  private epochSecond: string = "";
  /*
   * In-progress multi-line record being recombined, plus the timer that
   * force-flushes it after a period of stream silence. Each LogStream follows
   * exactly one container, so no per-source keying is needed here.
   */
  private pending: LogEntry | null = null;
  private pendingBytes: number = 0;
  private recombineTimer: NodeJS.Timeout | null = null;

  public constructor(
    kubeConfig: k8s.KubeConfig,
    context: PodContext,
    batcher: OTLPBatcher,
    logClient?: KubernetesLogClient,
  ) {
    this.key = makeStreamKey(context);
    this.context = context;
    this.log = logClient || new k8s.Log(kubeConfig);
    this.batcher = batcher;
  }

  public start(): void {
    if (this.stopped) {
      return;
    }
    void this.connect();
  }

  public stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    /*
     * Flush any in-progress multi-line record into the batcher before we tear
     * down. PodWatcher stops streams before the batcher drains, so this lands.
     */
    this.flushPending();
    if (this.activeRequest) {
      try {
        this.activeRequest.abort();
      } catch {
        // ignore
      }
      this.activeRequest = null;
    }
  }

  public getKey(): StreamKey {
    return this.key;
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const passthrough: PassThrough = new PassThrough();
    let carry: Buffer | null = null;
    let carryBytes: number = 0;
    let droppingUntilNewline: boolean = false;

    passthrough.on("data", (chunk: Buffer): void => {
      /*
       * Only scan new bytes. Decoding after framing also keeps UTF-8 characters
       * intact when Kubernetes splits one across two network chunks.
       */
      let start: number = 0;
      if (droppingUntilNewline) {
        const newline: number = chunk.indexOf(0x0a);
        if (newline === -1) {
          return;
        }
        droppingUntilNewline = false;
        start = newline + 1;
      }

      while (start < chunk.length) {
        const newline: number = chunk.indexOf(0x0a, start);
        if (!carry && newline !== -1 && newline - start <= MAX_LINE_BYTES) {
          // Most lines fit in one chunk and need no intermediate buffer.
          if (newline > start) {
            this.emitLine(chunk.toString("utf8", start, newline));
          }
          start = newline + 1;
          continue;
        }

        const end: number = newline === -1 ? chunk.length : newline;
        const length: number = Math.min(
          end - start,
          MAX_LINE_BYTES - carryBytes,
        );
        const truncated: boolean = start + length < end;
        /*
         * Grow geometrically, bounded even for a line arriving one byte
         * at a time. Release the allocation as soon as the line is done.
         */
        const needed: number = carryBytes + length;
        if (!carry || needed > carry.length) {
          const capacity: number = Math.min(
            MAX_LINE_BYTES,
            Math.max(needed, carryBytes * 2),
          );
          const next: Buffer = Buffer.allocUnsafe(capacity);
          carry?.copy(next, 0, 0, carryBytes);
          carry = next;
        }
        chunk.copy(carry, carryBytes, start, start + length);
        carryBytes = needed;
        if (newline === -1 && !truncated) {
          return;
        }

        // On truncation, leave an incomplete final character unflushed.
        this.emitLine(
          truncated
            ? new StringDecoder("utf8").write(carry.subarray(0, carryBytes))
            : carry.toString("utf8", 0, carryBytes),
        );
        carry = null;
        carryBytes = 0;
        droppingUntilNewline = newline === -1;
        start = end + 1;
      }
    });

    passthrough.on("end", (): void => {
      if (carry) {
        this.emitLine(carry.toString("utf8", 0, carryBytes));
        carry = null;
      }
      this.handleClose(null);
    });

    passthrough.on("error", (err: Error): void => {
      this.handleClose(err);
    });

    try {
      const sinceSeconds: number = this.firstStart ? SINCE_SECONDS_ON_START : 1;
      this.firstStart = false;
      /*
       * @kubernetes/client-node's Log.log() streams the response body into
       * the given writable and returns an AbortController. When the underlying
       * HTTP connection ends (container exits, network blip), the writable
       * gets its "end" event — which we then handle by reconnecting with
       * backoff.
       */
      const req: AbortController = await this.log.log(
        this.context.namespace,
        this.context.podName,
        this.context.containerName,
        passthrough,
        {
          follow: true,
          timestamps: true,
          sinceSeconds,
        },
      );
      if (this.stopped) {
        try {
          req.abort();
        } catch {
          // ignore
        }
        return;
      }
      this.activeRequest = req;
      this.consecutiveFailures = 0;
      Logger.debug("log stream connected", {
        key: this.key,
        namespace: this.context.namespace,
        pod: this.context.podName,
        container: this.context.containerName,
      });
    } catch (err: unknown) {
      this.handleClose(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private parseTimestamp(timestamp: string): string | null {
    /*
     * Kubernetes normally sends UTC timestamps. Within a burst only the
     * fractional digits change. Reuse the validated whole second and keep
     * the fraction as text so even the last nanosecond stays exact.
     */
    const utc: RegExpExecArray | null = UTC_TIMESTAMP.exec(timestamp);
    if (utc && utc[1] === this.utcSecond) {
      return this.epochSecond + (utc[2] ?? "").padEnd(9, "0");
    }

    const parsedMs: number = Date.parse(timestamp);
    if (Number.isNaN(parsedMs)) {
      return null;
    }
    if (utc && parsedMs >= 1000) {
      // Cache a canonical string independent of the (possibly huge) log line.
      this.utcSecond = new Date(parsedMs).toISOString().slice(0, 19);
      this.epochSecond = Math.floor(parsedMs / 1000).toString();
      return this.epochSecond + (utc[2] ?? "").padEnd(9, "0");
    }

    const subMs: RegExpMatchArray | null = timestamp.match(
      /\.(\d+)(?:Z|[+-]\d{2}:?\d{2})?$/,
    );
    let subNanos: bigint = 0n;
    if (subMs && subMs[1]) {
      const frac: string = (subMs[1] + "000000000").slice(0, 9);
      subNanos = BigInt(frac) - BigInt(parsedMs % 1000) * 1000000n;
      if (subNanos < 0n) {
        subNanos = 0n;
      }
    }
    return (BigInt(parsedMs) * 1000000n + subNanos).toString();
  }

  private emitLine(line: string): void {
    const match: RegExpExecArray | null = TS_SPLIT_REGEX.exec(line);
    const parsed: string | null = match ? this.parseTimestamp(match[1]!) : null;
    const body: string = match && parsed ? line.slice(match[0].length) : line;
    const timestampNanos: string =
      parsed ?? (BigInt(Date.now()) * 1000000n).toString();

    /*
     * Kubernetes embeds the stream marker (stdout/stderr) in CRI logs on disk
     * but not in the API response. Fall back to stdout; severity derivation
     * will still detect ERROR/WARN keywords in the body.
     */
    const entry: LogEntry = {
      timestampNanos,
      body,
      stream: "stdout",
      namespace: this.context.namespace,
      podName: this.context.podName,
      podUID: this.context.podUID,
      containerName: this.context.containerName,
      nodeName: this.context.nodeName,
      serviceName: this.context.serviceName,
      labels: this.context.labels,
    };
    this.recombine(entry);
  }

  /*
   * Recombine multi-line log events. The Kubernetes API emits one line per
   * newline, so a stack trace or pretty-printed JSON arrives as several lines.
   * We hold an in-progress record and append continuation lines — those that do
   * not start a new entry — onto its body, keeping the first line's timestamp,
   * so each event becomes a single log in OneUptime. A following first-entry
   * line (or a period of silence) flushes it. This mirrors the recombine
   * operator the DaemonSet collector and Docker agent use.
   */
  private recombine(entry: LogEntry): void {
    if (!LOG_RECOMBINE_ENABLED) {
      this.batcher.enqueue(entry);
      return;
    }

    const startsNewEntry: boolean = FIRST_ENTRY_REGEX.test(entry.body);
    if (!startsNewEntry && this.pending) {
      /*
       * Measure the first line only if it has continuations. Never rescan
       * the accumulated record to enforce the byte cap.
       */
      const combinedBytes: number =
        (this.pendingBytes || Buffer.byteLength(this.pending.body)) +
        1 +
        Buffer.byteLength(entry.body);
      if (combinedBytes <= LOG_RECOMBINE_MAX_BYTES) {
        this.pending.body += "\n" + entry.body;
        this.pendingBytes = combinedBytes;
        return;
      }
    }

    /*
     * New entry, nothing to merge into, or the record hit the size cap: flush
     * what we have and start a fresh record from this line.
     */
    if (this.pending) {
      this.batcher.enqueue(this.pending);
    }
    this.pending = entry;
    this.pendingBytes = 0;
    if (this.recombineTimer) {
      // Restart only for a new record. Continuations never extend its deadline.
      this.recombineTimer.refresh();
      return;
    }
    this.recombineTimer = setTimeout((): void => {
      this.recombineTimer = null;
      this.flushPending();
    }, LOG_RECOMBINE_FLUSH_MS);
  }

  private flushPending(): void {
    if (this.recombineTimer) {
      clearTimeout(this.recombineTimer);
      this.recombineTimer = null;
    }
    if (this.pending) {
      this.batcher.enqueue(this.pending);
      this.pending = null;
    }
  }

  private handleClose(err: Error | null): void {
    this.activeRequest = null;
    /*
     * The stream ended (container exited, rotated, or a network blip). Flush any
     * in-progress record rather than holding it across the reconnect backoff.
     */
    this.flushPending();
    if (this.stopped) {
      return;
    }
    this.consecutiveFailures++;
    const baseBackoff: number = Math.min(
      60000,
      1000 * Math.pow(2, Math.min(this.consecutiveFailures, 6)),
    );
    const jitterSpan: number = Math.round(baseBackoff * 0.2);
    const backoff: number = Math.max(
      500,
      baseBackoff - jitterSpan + Math.floor(Math.random() * jitterSpan * 2),
    );
    if (err) {
      Logger.warn("log stream closed with error; reconnecting", {
        key: this.key,
        error: err.message,
        backoffMs: backoff,
      });
    } else {
      /*
       * Normal end — container may have exited or rotated. Reconnect shortly;
       * if the container is gone, PodWatcher will stop() us.
       */
      Logger.debug("log stream ended; reconnecting", {
        key: this.key,
        backoffMs: backoff,
      });
    }
    this.reconnectTimer = setTimeout((): void => {
      this.reconnectTimer = null;
      void this.connect();
    }, backoff);
  }
}
