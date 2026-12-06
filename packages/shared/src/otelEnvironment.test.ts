import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import * as OtelEnvironment from "./otelEnvironment.ts";

const load = (env: Record<string, string>) =>
  OtelEnvironment.load.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const SPEC_OFF =
  "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set T3CODE_OTEL_SDK_DISABLED=false to export anyway";
const T3_OFF =
  "T3CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it";

describe("OtelEnvironment", () => {
  it.effect.each([
    { name: "spec true", env: { OTEL_SDK_DISABLED: "true" }, disabled: true, warnings: [SPEC_OFF] },
    { name: "t3 1", env: { T3CODE_OTEL_SDK_DISABLED: "1" }, disabled: true, warnings: [T3_OFF] },
    {
      name: "t3 false overrides spec true",
      env: { T3CODE_OTEL_SDK_DISABLED: "false", OTEL_SDK_DISABLED: "true" },
      disabled: false,
      warnings: [],
    },
  ])("$name", ({ env, disabled, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.strictEqual(resolved.disabled, disabled);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  it.effect.each([
    {
      name: "a percent-encoded list",
      env: { OTEL_RESOURCE_ATTRIBUTES: "team=core,message=hello%20world" },
      resourceAttributes: { team: "core", message: "hello world" },
      warnings: [],
    },
  ])("resource attributes: $name", ({ env, resourceAttributes, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.deepStrictEqual(resolved.resourceAttributes, resourceAttributes);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  describe("endpoints", () => {
    const urlOf = (signal: OtelEnvironment.OtelSignal) =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ url }) => url,
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "generic endpoint appends each signal's path, keeping the query",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base?api_key=secret" },
        traces: "https://collector:4318/base/v1/traces?api_key=secret",
        metrics: "https://collector:4318/base/v1/metrics?api_key=secret",
        logs: "https://collector:4318/base/v1/logs?api_key=secret",
        warnings: [],
      },
      {
        name: "a per-signal endpoint beats the generic one",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/custom",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "https://tempo:4318/custom",
        metrics: "https://collector:4318/base/v1/metrics",
        logs: "https://collector:4318/base/v1/logs",
        warnings: [],
      },
      {
        name: "the kill switch wins outright over a valid endpoint",
        env: {
          T3CODE_OTEL_SDK_DISABLED: "true",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "Unset",
        metrics: "Unset",
        logs: "Unset",
        warnings: [T3_OFF],
      },
      {
        name: "an exporter of none turns off only its signal",
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
          OTEL_LOGS_EXPORTER: "none",
        },
        traces: "https://collector:4318/v1/traces",
        metrics: "https://collector:4318/v1/metrics",
        logs: "Off",
        warnings: [],
      },
    ])("$name", ({ env, traces, metrics, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.strictEqual(urlOf(resolved.traces), traces);
        assert.strictEqual(urlOf(resolved.metrics), metrics);
        assert.strictEqual(urlOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );

    const ENDPOINT = { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318" };
    const exportOf = (signal: OtelEnvironment.OtelSignal): unknown =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ protocol, headers }) => ({ protocol, headers }),
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "a per-signal protocol and headers beat the generic ones",
        env: {
          ...ENDPOINT,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: "api-key=shared",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "api-key=traces%20only",
        },
        traces: { protocol: "http/protobuf", headers: { "api-key": "traces only" } },
        logs: { protocol: "http/json", headers: { "api-key": "shared" } },
        warnings: [],
      },
    ])("$name", ({ env, traces, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.deepStrictEqual(exportOf(resolved.traces), traces);
        assert.deepStrictEqual(exportOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );
  });

  describe("resolveSignalEndpoint", () => {
    const t3Export = {
      protocol: "http/json",
      headers: { "x-key": "t3" },
      exportIntervalMs: 5_000,
    } as const;
    const withLogs = (logs: OtelEnvironment.OtelSignal, disabled = false) => ({
      ...OtelEnvironment.none,
      disabled,
      logs,
    });
    const otelExport = OtelEnvironment.OtelSignal.Export({
      url: "http://otel:4318/v1/logs",
      variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
      protocol: "http/protobuf",
      headers: { "x-key": "otel" },
    });
    it.each([
      {
        name: "the fork blocks an explicit T3 endpoint even when OTEL enables export",
        otel: withLogs(OtelEnvironment.OtelSignal.Off()),
        t3Url: "http://t3:4318/v1/logs",
        expected: undefined,
      },
      {
        name: "the fork blocks OTEL endpoints and fallback endpoints",
        otel: withLogs(otelExport),
        t3Url: " ",
        expected: undefined,
      },
      {
        name: "a signal the OTEL variables turned off does not fall through",
        otel: withLogs(OtelEnvironment.OtelSignal.Off()),
        t3Url: undefined,
        expected: undefined,
      },
      {
        name: "the fork blocks the Settings fallback",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t3Url: undefined,
        expected: undefined,
      },
      {
        name: "the fork blocks a desktop bootstrap URL",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t3Url: undefined,
        bootstrapUrl: "http://desktop:4318/v1/logs",
        expected: undefined,
      },
      {
        name: "the fork blocks a desktop bootstrap URL that forwards the setting",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t3Url: undefined,
        bootstrapUrl: " http://settings:4318/v1/logs ",
        expected: undefined,
      },
    ])("$name", ({ otel, t3Url, bootstrapUrl = "", expected }) => {
      assert.deepStrictEqual(
        OtelEnvironment.resolveSignalEndpoint(
          otel,
          "logs",
          { url: t3Url, export: t3Export },
          { bootstrapUrl, settingsUrl: "http://settings:4318/v1/logs" },
        ),
        expected,
      );
    });
  });

  it.effect("an exporter of none keeps the Settings endpoint from re-enabling its signal", () =>
    Effect.gen(function* () {
      const otel = yield* load({ OTEL_LOGS_EXPORTER: "none" });
      const t3 = {
        url: undefined,
        export: { protocol: "http/json", headers: undefined, exportIntervalMs: 10_000 },
      } as const;
      assert.strictEqual(
        OtelEnvironment.resolveSignalEndpoint(otel, "logs", t3, {
          bootstrapUrl: undefined,
          settingsUrl: "http://settings:4318/v1/logs",
        }),
        undefined,
      );
      assert.strictEqual(
        OtelEnvironment.resolveSignalEndpoint(otel, "traces", t3, {
          bootstrapUrl: undefined,
          settingsUrl: "http://settings:4318/v1/traces",
        }),
        undefined,
      );
    }),
  );
});

describe("isRelayTracingEnabled", () => {
  it("turns off for DO_NOT_TRACK, even when T3 telemetry is on", () => {
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "1" }));
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({
        DO_NOT_TRACK: "true",
        T3CODE_TELEMETRY_ENABLED: "1",
      }),
    );
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "0" }));
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "" }));
  });

  it("defaults on and respects the T3CODE SDK override of the standard kill switch", () => {
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({}));
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ OTEL_SDK_DISABLED: "true" }));
    assert.isTrue(
      OtelEnvironment.isRelayTracingEnabled({
        OTEL_SDK_DISABLED: "true",
        T3CODE_OTEL_SDK_DISABLED: "false",
      }),
    );
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({
        OTEL_SDK_DISABLED: "false",
        T3CODE_OTEL_SDK_DISABLED: "true",
      }),
    );
  });

  it.effect("product opt-out beats SDK enable without disabling user-configured tracing", () =>
    Effect.gen(function* () {
      const env = {
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_OTEL_SDK_DISABLED: "false",
        OTEL_SDK_DISABLED: "true",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://user.example.test/v1/traces",
      };
      assert.isFalse(OtelEnvironment.isRelayTracingEnabled(env));

      const otel = yield* load(env);
      assert.isFalse(otel.disabled);
      assert.deepStrictEqual(
        otel.traces,
        OtelEnvironment.OtelSignal.Export({
          url: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
          variable: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
          protocol: "http/protobuf",
          headers: undefined,
        }),
      );
    }),
  );
});
