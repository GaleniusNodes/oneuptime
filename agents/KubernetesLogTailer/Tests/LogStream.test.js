process.env.ONEUPTIME_URL = "http://test.invalid";
process.env.ONEUPTIME_API_KEY = "test-key";
process.env.CLUSTER_NAME = "test-cluster";
process.env.LOG_LEVEL = "error";
process.env.LOG_RECOMBINE_MAX_BYTES = "128";
process.env.LOG_RECOMBINE_ENABLED = "true";

const assert = require("node:assert/strict");
const test = require("node:test");
const { LogStream, MAX_LINE_BYTES } = require("../build/dist/LogStream");

const context = {
  namespace: "payments",
  podName: "api-123",
  podUID: "pod-uid",
  containerName: "api",
  nodeName: "worker-1",
  labels: { app: "api" },
  serviceName: "api",
};

const flush = () => {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
};

function captureStream() {
  const entries = [];
  let input;
  const stream = new LogStream(
    {},
    context,
    { enqueue: (entry) => entries.push(entry) },
    {
      log: async (_ns, _pod, _container, writable) => {
        input = writable;
        return new AbortController();
      },
    },
  );
  stream.start();
  return { stream, input, entries };
}

test("frames UTF-8 across chunks and flushes the last partial line exactly once", async () => {
  const { stream, input, entries } = captureStream();
  try {
    const data = Buffer.from(
      "\n2026-04-22T10:12:33.123456789Z Grüße 🌍\n\n2026-04-22T10:12:33.5Z   詳細\nlast",
    );
    for (let i = 0; i < data.length; i++) {
      input.write(data.subarray(i, i + 1));
    }
    input.end();
    await flush();
    assert.deepEqual(
      entries.map((entry) => entry.body),
      ["Grüße 🌍\n  詳細", "last"],
    );
    assert.equal(entries[0].timestampNanos, "1776852753123456789");
  } finally {
    stream.stop();
  }
  assert.equal(entries.length, 2);
});

test("the line cap counts bytes and skips only the remainder of an oversized line", () => {
  const { stream, input, entries } = captureStream();
  const exact = "é".repeat(MAX_LINE_BYTES / 2);
  const almost = "a".repeat(MAX_LINE_BYTES - 1);
  try {
    input.write(exact);
    input.write("\n" + almost + "🌍lost\nsecond\n");
    input.write(almost);
    input.write(Buffer.from("é").subarray(0, 1));
    input.write(Buffer.from("é").subarray(1));
    input.write("still too long");
    input.write("\nthird\n");
  } finally {
    stream.stop();
  }
  assert.deepEqual(
    entries.map((entry) => entry.body),
    [exact, almost, "second", almost, "third"],
  );
});

test("recombined records include separators and UTF-8 bytes in the limit", () => {
  const { stream, input, entries } = captureStream();
  const header = "é".repeat(60);
  try {
    input.write(header + "\n é\n é\n x\n y\n");
  } finally {
    stream.stop();
  }
  assert.deepEqual(
    entries.map((entry) => entry.body),
    [header + "\n é\n é", " x\n y"],
  );
});

test("timestamps preserve fractions, second changes, offsets and invalid input", () => {
  const { stream, input, entries } = captureStream();
  try {
    input.write(
      [
        "2026-04-22T10:12:33.123456789Z first",
        "2026-04-22T10:12:33.000000001Z second",
        "2026-04-22T10:12:33.5Z third",
        "2026-04-22T10:12:33Z fourth",
        "2026-04-22T10:12:34.009Z fifth",
        "2026-04-22T12:12:34.000000012+02:00 sixth",
        "2026-04-22T10:12:34.badZ malformed",
        "1970-01-01T00:00:00.000000005Z epoch",
        "",
      ].join("\n"),
    );
  } finally {
    stream.stop();
  }
  assert.deepEqual(
    entries.map((entry) => entry.body),
    [
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
      "sixth",
      "2026-04-22T10:12:34.badZ malformed",
      "epoch",
    ],
  );
  assert.deepEqual(
    entries.slice(0, 6).map((entry) => entry.timestampNanos),
    [
      "1776852753123456789",
      "1776852753000000001",
      "1776852753500000000",
      "1776852753000000000",
      "1776852754009000000",
      "1776852754000000012",
    ],
  );
  assert.equal(entries[7].timestampNanos, "5");
});

test("only new records refresh the timer, and silence flushes the pending record", (t) => {
  const { stream, input, entries } = captureStream();
  const timers = [];
  t.mock.method(global, "setTimeout", (callback) => {
    const timer = { callback, refresh: t.mock.fn() };
    timers.push(timer);
    return timer;
  });
  try {
    input.write("one\n  frame\ntwo\n  frame\n");
    assert.equal(timers.length, 1);
    assert.equal(timers[0].refresh.mock.callCount(), 1);
    assert.deepEqual(
      entries.map((entry) => entry.body),
      ["one\n  frame"],
    );
    timers[0].callback();
    assert.deepEqual(
      entries.map((entry) => entry.body),
      ["one\n  frame", "two\n  frame"],
    );
    input.write("three\n");
    assert.equal(timers.length, 2);
    timers[1].callback();
  } finally {
    stream.stop();
  }
  assert.equal(entries.length, 3);
});

test("uses the v2 log options and aborts an active stream on stop", async () => {
  const controller = new AbortController();
  const calls = [];
  const logClient = {
    log: async (...args) => {
      calls.push(args);
      return controller;
    },
  };
  const stream = new LogStream({}, context, { enqueue: () => {} }, logClient);

  stream.start();
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "payments");
  assert.equal(calls[0][1], "api-123");
  assert.equal(calls[0][2], "api");
  assert.deepEqual(calls[0][4], {
    follow: true,
    timestamps: true,
    sinceSeconds: 10,
  });
  assert.equal(controller.signal.aborted, false);

  stream.stop();
  assert.equal(controller.signal.aborted, true);
});

test("aborts a stream that resolves after stop", async () => {
  const controller = new AbortController();
  let resolveRequest;
  const logClient = {
    log: () => {
      return new Promise((resolve) => {
        resolveRequest = resolve;
      });
    },
  };
  const stream = new LogStream({}, context, { enqueue: () => {} }, logClient);

  stream.start();
  await flush();
  stream.stop();
  resolveRequest(controller);
  await flush();

  assert.equal(controller.signal.aborted, true);
});
