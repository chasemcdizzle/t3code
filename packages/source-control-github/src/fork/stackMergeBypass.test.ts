import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as GitHubRequestPolicy from "../server/GitHubRequestPolicy.ts";
import type * as GitHubRest from "../server/GitHubRest.ts";
import { retryProtectedRefStackMerge, type StackMergeResponse } from "./stackMergeBypass.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const MergeResponseSchema = Schema.Struct({
  status: Schema.Literals(["pending", "merged", "enqueued", "failed"]),
  details: Schema.Struct({
    uuid: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
});
const decodeMergeResponseSchema = Schema.decodeEffect(Schema.fromJsonString(MergeResponseSchema));

class TestInvalidResponseError extends Schema.TaggedError<TestInvalidResponseError>()(
  "GitHubStackResponseInvalidError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

const testDecode = (raw: string) =>
  decodeMergeResponseSchema(raw).pipe(
    Effect.mapError((cause) => new TestInvalidResponseError({ cause })),
  );

const testOnInvalid = () => new TestInvalidResponseError({});

const protectedRefFailure: StackMergeResponse = {
  status: "failed",
  details: { message: "Cannot update this protected ref." },
};

const baseInput = {
  repository: "acme/web",
  host: "github.com",
  number: 3,
};

const baseStack = { base: "dev" };

const singleLayer = [{ number: 3, headSha: "ccc" }];
const multiLayer = [
  { number: 2, headSha: "bbb" },
  { number: 3, headSha: "ccc" },
];

type RecordedCall = {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
};

type FakeRestResponse = {
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly truncated?: boolean;
  readonly rawBody?: string;
};

type RouteHandler = (
  call: RecordedCall,
) => Effect.Effect<unknown, GitHubRequestPolicy.GitHubApiError>;

function isFakeRestResponse(value: unknown): value is FakeRestResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "body" in value &&
    ("headers" in value || "truncated" in value || "rawBody" in value)
  );
}

function makeRestService(handler: RouteHandler) {
  const calls: Array<RecordedCall> = [];
  const api: GitHubRest.GitHubRest["Service"] = {
    rest: (request) => {
      const call: RecordedCall = {
        method: request.method ?? "GET",
        path: request.path,
        body: request.body,
      };
      calls.push(call);
      return handler(call).pipe(
        Effect.map((result): GitHubRest.GitHubRestResponse => {
          if (isFakeRestResponse(result)) {
            return {
              status: 200,
              headers: result.headers ?? {},
              body: result.rawBody ?? encodeJson(result.body),
              truncated: result.truncated ?? false,
              invalidUtf8: false,
            };
          }
          return {
            status: 200,
            headers: {},
            body: encodeJson(result),
            truncated: false,
            invalidUtf8: false,
          };
        }),
      );
    },
    credential: () => Effect.succeed({ token: Redacted.make("token"), fingerprint: "fp" }),
    appCredential: () => Effect.succeedNone,
    withRepositoryAccount: (_input, effect) => effect,
  };
  return { api, calls };
}

function updateAndCiRules(options?: {
  readonly strict?: boolean;
  readonly integrationId?: number | null;
  readonly extraRules?: ReadonlyArray<unknown>;
}) {
  return [
    { type: "update" },
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: options?.strict ?? false,
        required_status_checks: [
          {
            context: "CI Success",
            integration_id: options?.integrationId === undefined ? 15368 : options.integrationId,
          },
        ],
      },
    },
    ...(options?.extraRules ?? []),
  ];
}

function checkRun(
  overrides?: Partial<{
    readonly id: number;
    readonly name: string;
    readonly status: string;
    readonly conclusion: string | null;
    readonly appId: number;
  }>,
) {
  return {
    id: overrides?.id ?? 100,
    name: overrides?.name ?? "CI Success",
    status: overrides?.status ?? "completed",
    conclusion: overrides?.conclusion === undefined ? "success" : overrides.conclusion,
    app: { id: overrides?.appId ?? 15368 },
  };
}

it.effect(
  "retries with bypass_rules: true and polls pending -> merged on update-restricted branch with green CI",
  () =>
    Effect.gen(function* () {
      let pollCount = 0;
      const { api, calls } = makeRestService((call) => {
        if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
          return Effect.succeed(updateAndCiRules());
        }
        if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
          return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
        }
        if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
          return Effect.succeed({ status: "pending", details: { uuid: "job-1" } });
        }
        if (call.path === "repos/acme/web/pulls/3/merge-async/job-1") {
          pollCount += 1;
          return Effect.succeed(
            pollCount === 1
              ? { status: "pending", details: { uuid: "job-1" } }
              : { status: "merged", details: {} },
          );
        }
        return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
      });

      const fiber = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        singleLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("2 seconds");
      const result = yield* Fiber.join(fiber);

      expect(result).toEqual({ status: "merged", details: {} });
      const retryPut = calls.find((call) => call.method === "PUT");
      expect(retryPut?.body).toEqual({
        merge_method: "squash",
        merge_action: "default",
        sha: "ccc",
        bypass_rules: true,
      });
      expect(pollCount).toBe(2);
    }),
);

it.effect("returns original failure with zero extra API calls on non-matching message", () =>
  Effect.gen(function* () {
    const otherFailure: StackMergeResponse = {
      status: "failed",
      details: { message: "Required status check is failing." },
    };
    const { api, calls } = makeRestService(() =>
      Effect.die(new Error("Should not call GitHub API")),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      otherFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(otherFailure);
    expect(calls).toHaveLength(0);
  }),
);

it.effect("fails closed when a lower open layer is missing a required check", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      if (call.path === "repos/acme/web/commits/bbb/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 0, check_runs: [] });
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      multiLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when update rule is missing", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() => Effect.succeed([{ type: "deletion" }]));

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when merge_queue rule is present", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(updateAndCiRules({ extraRules: [{ type: "merge_queue" }] })),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when pull_request rule requires approving reviews", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(
        updateAndCiRules({
          extraRules: [
            {
              type: "pull_request",
              parameters: { required_approving_review_count: 1 },
            },
          ],
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when pull_request rule requires code owner review", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(
        updateAndCiRules({
          extraRules: [
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 0,
                require_code_owner_review: true,
              },
            },
          ],
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when pull_request rule requires review thread resolution", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(
        updateAndCiRules({
          extraRules: [
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 0,
                required_review_thread_resolution: true,
              },
            },
          ],
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect(
  "fails closed when an unknown blocking rule type such as required_signatures is present",
  () =>
    Effect.gen(function* () {
      const { api, calls } = makeRestService(() =>
        Effect.succeed(updateAndCiRules({ extraRules: [{ type: "required_signatures" }] })),
      );

      const result = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        singleLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      );

      expect(result).toBe(protectedRefFailure);
      expect(calls).toHaveLength(1);
    }),
);

it.effect("fails closed when strict up-to-date policy is enabled and branch is behind", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ strict: true }));
      }
      if (call.path === "repos/acme/web/compare/dev...ccc?per_page=1") {
        return Effect.succeed({ behind_by: 1 });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("retries when strict up-to-date policy is enabled and branch is up to date", () =>
  Effect.gen(function* () {
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ strict: true }));
      }
      if (call.path === "repos/acme/web/compare/dev...ccc?per_page=1") {
        return Effect.succeed({ behind_by: 0 });
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed({ status: "merged", details: {} });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toEqual({ status: "merged", details: {} });
  }),
);

it.effect("fails closed when required check is in_progress", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      return Effect.succeed({
        total_count: 1,
        check_runs: [checkRun({ status: "in_progress", conclusion: null })],
      });
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when required check failed", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      return Effect.succeed({
        total_count: 1,
        check_runs: [checkRun({ status: "completed", conclusion: "failure" })],
      });
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when required check integration_id does not match", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ integrationId: 15368 }));
      }
      return Effect.succeed({
        total_count: 1,
        check_runs: [checkRun({ appId: 99999 })],
      });
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("passes via legacy commit status when integration_id is null", () =>
  Effect.gen(function* () {
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ integrationId: null }));
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 0, check_runs: [] });
      }
      if (call.path === "repos/acme/web/commits/ccc/status?per_page=100") {
        return Effect.succeed({ statuses: [{ context: "CI Success", state: "success" }] });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed({ status: "merged", details: {} });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toEqual({ status: "merged", details: {} });
  }),
);

it.effect("uses the newest check run by id when multiple runs share a context", () =>
  Effect.gen(function* () {
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({
          total_count: 2,
          check_runs: [
            checkRun({ id: 10, conclusion: "failure" }),
            checkRun({ id: 20, conclusion: "success" }),
          ],
        });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed({ status: "merged", details: {} });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toEqual({ status: "merged", details: {} });
  }),
);

it.effect("returns failed response when the bypass retry itself is refused", () =>
  Effect.gen(function* () {
    const retryRefused: StackMergeResponse = {
      status: "failed",
      details: { message: "Cannot update this protected ref." },
    };
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed(retryRefused);
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toEqual(retryRefused);
  }),
);

it.effect("fails closed when the branch rules request returns a REST error", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.fail(
        new GitHubRequestPolicy.GitHubApiRequestError({
          host: "github.com",
          operation: "runGitHubStackAction",
          cause: new Error("500"),
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when a blocking rule appears on page 2 of rules/branches", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed({
          body: [{ type: "update" }],
          headers: {
            link: '<https://api.github.com/repos/acme/web/rules/branches/dev?per_page=100&page=2>; rel="next"',
          },
        });
      }
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100&page=2") {
        return Effect.succeed({
          body: [{ type: "merge_queue" }],
          headers: {},
        });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(2);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when rules/branches response is truncated", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed({
        body: updateAndCiRules(),
        truncated: true,
      }),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when rules/branches exceeds 10 pages", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed({
        body: [{ type: "update" }],
        headers: {
          link: '<https://api.github.com/repos/acme/web/rules/branches/dev?per_page=100&page=next>; rel="next"',
        },
      }),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(10);
  }),
);

it.effect("fails closed when check-runs response is truncated", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      return Effect.succeed({
        body: { total_count: 1, check_runs: [checkRun()] },
        truncated: true,
      });
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("follows rel=next on check-runs even when total_count is already reached", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({
          body: { total_count: 1, check_runs: [checkRun({ id: 10, conclusion: "success" })] },
          headers: {
            link: '<https://api.github.com/repos/acme/web/commits/ccc/check-runs?per_page=100&page=2>; rel="next"',
          },
        });
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100&page=2") {
        return Effect.succeed({
          body: { total_count: 1, check_runs: [checkRun({ id: 20, conclusion: "failure" })] },
          headers: {},
        });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when compare response is truncated under strict policy", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ strict: true }));
      }
      return Effect.succeed({
        body: { behind_by: 0 },
        truncated: true,
      });
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("fails closed when pull_request rule requires last push approval", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(
        updateAndCiRules({
          extraRules: [
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 0,
                require_last_push_approval: true,
              },
            },
          ],
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect("fails closed when pull_request rule has non-empty required_reviewers", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService(() =>
      Effect.succeed(
        updateAndCiRules({
          extraRules: [
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 0,
                required_reviewers: [{ type: "Team", reviewer: { id: 1 } }],
              },
            },
          ],
        }),
      ),
    );

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls).toHaveLength(1);
  }),
);

it.effect(
  "fails closed when pull_request rule allowed_merge_methods excludes the requested merge method",
  () =>
    Effect.gen(function* () {
      const { api, calls } = makeRestService(() =>
        Effect.succeed(
          updateAndCiRules({
            extraRules: [
              {
                type: "pull_request",
                parameters: {
                  required_approving_review_count: 0,
                  allowed_merge_methods: ["rebase"],
                },
              },
            ],
          }),
        ),
      );

      const result = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        singleLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      );

      expect(result).toBe(protectedRefFailure);
      expect(calls).toHaveLength(1);
    }),
);

it.effect(
  "fails closed when a passing check run is paired with a failing legacy commit status",
  () =>
    Effect.gen(function* () {
      const { api, calls } = makeRestService((call) => {
        if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
          return Effect.succeed(updateAndCiRules({ integrationId: null }));
        }
        if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
          return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
        }
        if (call.path === "repos/acme/web/commits/ccc/status?per_page=100") {
          return Effect.succeed({ statuses: [{ context: "CI Success", state: "failure" }] });
        }
        return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
      });

      const result = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        singleLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      );

      expect(result).toBe(protectedRefFailure);
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
    }),
);

it.effect("paginates legacy commit statuses and fails closed on page 2 pending status", () =>
  Effect.gen(function* () {
    const { api, calls } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ integrationId: null }));
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
      }
      if (call.path === "repos/acme/web/commits/ccc/status?per_page=100") {
        return Effect.succeed({
          body: { statuses: [{ context: "other", state: "success" }] },
          headers: {
            link: '<https://api.github.com/repos/acme/web/commits/ccc/status?per_page=100&page=2>; rel="next"',
          },
        });
      }
      if (call.path === "repos/acme/web/commits/ccc/status?per_page=100&page=2") {
        return Effect.succeed({
          body: { statuses: [{ context: "CI Success", state: "pending" }] },
          headers: {},
        });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toBe(protectedRefFailure);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  }),
);

it.effect("treats integration_id -1 as unrestricted and passes via legacy commit status", () =>
  Effect.gen(function* () {
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules({ integrationId: -1 }));
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 0, check_runs: [] });
      }
      if (call.path === "repos/acme/web/commits/ccc/status?per_page=100") {
        return Effect.succeed({ statuses: [{ context: "CI Success", state: "success" }] });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed({ status: "merged", details: {} });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const result = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    );

    expect(result).toEqual({ status: "merged", details: {} });
  }),
);

it.effect(
  "fails closed when strict policy is enabled and a lower open layer is behind even though the top layer is current",
  () =>
    Effect.gen(function* () {
      const { api, calls } = makeRestService((call) => {
        if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
          return Effect.succeed(updateAndCiRules({ strict: true }));
        }
        if (call.path === "repos/acme/web/compare/dev...bbb?per_page=1") {
          return Effect.succeed({ behind_by: 1 });
        }
        if (call.path === "repos/acme/web/compare/dev...ccc?per_page=1") {
          return Effect.succeed({ behind_by: 0 });
        }
        return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
      });

      const result = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        multiLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      );

      expect(result).toBe(protectedRefFailure);
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
    }),
);

it.effect("fails with invalid response error when retry merge-async returns malformed JSON", () =>
  Effect.gen(function* () {
    const { api } = makeRestService((call) => {
      if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
        return Effect.succeed(updateAndCiRules());
      }
      if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
        return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
      }
      if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
        return Effect.succeed({ body: null, rawBody: "{not json" });
      }
      return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
    });

    const error = yield* retryProtectedRefStackMerge(
      api,
      baseInput,
      baseStack,
      singleLayer,
      "squash",
      protectedRefFailure,
      testDecode,
      testOnInvalid,
    ).pipe(Effect.flip);

    expect(error._tag).toBe("GitHubStackResponseInvalidError");
  }),
);

it.effect(
  "fails with invalid response error when retry merge-async returns pending without uuid",
  () =>
    Effect.gen(function* () {
      const { api } = makeRestService((call) => {
        if (call.path === "repos/acme/web/rules/branches/dev?per_page=100") {
          return Effect.succeed(updateAndCiRules());
        }
        if (call.path === "repos/acme/web/commits/ccc/check-runs?per_page=100") {
          return Effect.succeed({ total_count: 1, check_runs: [checkRun()] });
        }
        if (call.method === "PUT" && call.path === "repos/acme/web/pulls/3/merge-async") {
          return Effect.succeed({ status: "pending", details: {} });
        }
        return Effect.die(new Error(`Unexpected call: ${call.method} ${call.path}`));
      });

      const error = yield* retryProtectedRefStackMerge(
        api,
        baseInput,
        baseStack,
        singleLayer,
        "squash",
        protectedRefFailure,
        testDecode,
        testOnInvalid,
      ).pipe(Effect.flip);

      expect(error._tag).toBe("GitHubStackResponseInvalidError");
    }),
);
