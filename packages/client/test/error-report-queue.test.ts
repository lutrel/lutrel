import { errorReportSchema } from "@repo/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
// Loaded once at collection (no time limit): a cold load inside beforeEach outlasted the 10s hook limit under a full run.
import "../src/errors/error-report-queue";
import { PREF_KEYS } from "../src/preferences/preference-keys";

const SECRET = "fake-secret-hunter2";
const env = {
  platform: "web",
  appVersion: "v1.2.3",
  os: "macos",
  route: "/record/abc123?x=1",
} as const;

type Module = typeof import("../src/errors/error-report-queue");
let mod: Module;
let values: Map<string, string>;

const store = {
  get: (key: string) => values.get(key) ?? null,
  set: (key: string, value: string) => void values.set(key, value),
  remove: (key: string) => void values.delete(key),
};

const optIn = () => mod.setErrorReportsEnabled(true);
const sender = () => vi.fn().mockResolvedValue(undefined);

/** An error that carries the secret everywhere an error can: message, name, code, extra fields, stack URLs. */
function leakyError(): Error {
  const err = new Error(`bad input ${SECRET}\n    at ${SECRET} (${SECRET}.js:1:1)`);
  Object.assign(err, { code: SECRET, input: { password: SECRET }, cause: new Error(SECRET) });
  err.stack = [
    `Error: ${err.message}`,
    `    at saveRecord (https://vault.example.com/assets/index-Ab12.js?token=${SECRET}:10:20)`,
    `    at https://vault.example.com/record/${SECRET}:3:4`,
    `open@https://vault.example.com/assets/open-Cd34.js#${SECRET}:5:6`,
    `    at anonymous (address at /var/mobile/${SECRET}/main.jsbundle:1:234)`,
    `input was ${SECRET}`,
  ].join("\n");
  return err;
}

beforeEach(async () => {
  vi.resetModules();
  mod = await import("../src/errors/error-report-queue");
  values = new Map();
  mod.setErrorReportStore(store);
});

describe("error report payload", () => {
  it("holds only allowlisted fields, even when the error carries a fake secret", async () => {
    const send = sender();
    optIn();
    mod.setErrorReportSender(send);
    const err = leakyError();
    err.name = SECRET;

    mod.captureErrorReport(err, env);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());

    const payload = send.mock.calls[0]?.[0];
    expect(JSON.stringify(payload)).not.toContain("hunter2");
    expect(payload).toEqual({
      errorId: expect.stringMatching(/^[0-9a-f]{8}$/),
      name: "Error",
      frames: [
        "at saveRecord (index-Ab12.js:10:20)",
        "at <anonymous>:3:4",
        "at open (open-Cd34.js:5:6)",
        "at anonymous (main.jsbundle:1:234)",
      ],
      version: "v1.2.3",
      platform: "web",
      os: "macos",
      route: "/record/:id",
    });
    expect(errorReportSchema.safeParse(payload).success).toBe(true);
  });

  it("keeps an error's class name and code", () => {
    mod.captureErrorReport(Object.assign(new TypeError(SECRET), { code: "E_QUOTA" }), env);
    expect(mod.getUnsentErrorReports()[0]).toMatchObject({ name: "TypeError", code: "E_QUOTA" });
  });

  it("sends no frames when the message was changed after the stack was taken", () => {
    const err = new Error("x");
    err.stack = `Error: old\n    at ${SECRET} (a.js:1:1)\n    at real (app.js:2:2)`;
    err.message = "new";
    mod.captureErrorReport(err, env);
    expect(mod.getUnsentErrorReports()[0]?.frames).toEqual([]);
  });

  it("reads a stack without a header line (Firefox, Safari)", () => {
    const err = new Error("boom");
    err.stack = "save@https://vault.example.com/assets/index-Ab12.js:10:20\n";
    mod.captureErrorReport(err, env);
    expect(mod.getUnsentErrorReports()[0]?.frames).toEqual(["at save (index-Ab12.js:10:20)"]);
  });

  it("takes nothing from a thrown non-error", () => {
    mod.captureErrorReport(SECRET, env);
    expect(mod.getUnsentErrorReports()[0]).toMatchObject({ name: "NonError", frames: [] });
    expect(JSON.stringify([...values])).not.toContain("hunter2");
  });
});

describe("opt-in", () => {
  it("sends nothing by default, and keeps the report to view and copy", () => {
    const send = sender();
    mod.setErrorReportSender(send);
    mod.captureErrorReport(new Error("x"), env);
    expect(send).not.toHaveBeenCalled();
    expect(mod.getUnsentErrorReports()).toHaveLength(1);
  });

  it("does not send what happened before the opt-in", () => {
    const send = sender();
    mod.captureErrorReport(new Error("x"), env);
    optIn();
    mod.setErrorReportSender(send);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a crash that was first seen before the opt-in, once it happens again", async () => {
    const send = sender();
    mod.setErrorReportSender(send);
    const stack = "Error: x\n    at loop (app.js:1:1)";
    mod.captureErrorReport(Object.assign(new Error("x"), { stack }), env);
    optIn();
    mod.captureErrorReport(Object.assign(new Error("x"), { stack }), env);
    await vi.waitFor(() => expect(mod.getUnsentErrorReports()).toHaveLength(0));
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds a report until a sender is attached, then drops it once sent", async () => {
    optIn();
    mod.captureErrorReport(new Error("x"), env);
    expect(mod.getUnsentErrorReports()).toHaveLength(1);

    const send = sender();
    mod.setErrorReportSender(send);
    await vi.waitFor(() => expect(mod.getUnsentErrorReports()).toHaveLength(0));
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps a report the server did not take", async () => {
    optIn();
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    mod.setErrorReportSender(send);
    mod.captureErrorReport(new Error("x"), env);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(mod.getUnsentErrorReports()).toHaveLength(1);
  });

  it("never sends a waiting report after the opt-out, even after opting in again", () => {
    optIn();
    mod.captureErrorReport(new Error("x"), env);
    mod.setErrorReportsEnabled(false);
    optIn();
    const send = sender();
    mod.setErrorReportSender(send);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("limits", () => {
  it("keeps one report per error object and per identical stack, ten at most", () => {
    const err = new Error("x");
    mod.captureErrorReport(err, env);
    mod.captureErrorReport(err, env);
    expect(mod.getUnsentErrorReports()).toHaveLength(1);
    for (let line = 1; line <= 20; line++) {
      const next = new Error("x");
      next.stack = `Error: x\n    at loop (app.js:${line}:1)`;
      mod.captureErrorReport(next, env);
      mod.captureErrorReport(Object.assign(new Error("x"), { stack: next.stack }), env);
    }
    expect(mod.getUnsentErrorReports()).toHaveLength(10);
  });

  it("sends at most five per app run", async () => {
    optIn();
    const send = sender();
    mod.setErrorReportSender(send);
    for (let line = 1; line <= 8; line++) {
      mod.captureErrorReport(
        Object.assign(new Error("x"), { stack: `Error: x\n    at loop (app.js:${line}:1)` }),
        env,
      );
    }
    await vi.waitFor(() => expect(mod.getUnsentErrorReports()).toHaveLength(3));
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("drops a stored entry that isn't a valid report", () => {
    values.set(
      PREF_KEYS.unsentErrorReports,
      JSON.stringify([{ send: true, report: { message: SECRET } }, "junk"]),
    );
    expect(mod.getUnsentErrorReports()).toEqual([]);
  });

  it("deletes the unsent reports on request", () => {
    mod.captureErrorReport(new Error("x"), env);
    mod.clearUnsentErrorReports();
    expect(mod.getUnsentErrorReports()).toEqual([]);
  });
});
