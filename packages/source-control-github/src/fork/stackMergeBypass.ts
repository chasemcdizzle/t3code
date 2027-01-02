import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as GitHubRest from "./../server/GitHubRest.ts";

const PROTECTED_REF_MESSAGE = "cannot update this protected ref.";
const MAX_PAGINATION_PAGES = 10;
const MERGE_POLL_TIMEOUT_MS = 5 * 60_000;

const ALLOWED_STATIC_RULE_TYPES = new Set([
  "update",
  "deletion",
  "non_fast_forward",
  "creation",
  "file_path_restriction",
]);

const MergeResponse = Schema.Struct({
  status: Schema.Literals(["pending", "merged", "enqueued", "failed"]),
  details: Schema.Struct({
    uuid: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
});

export type StackMergeResponse = typeof MergeResponse.Type;

const BranchRule = Schema.Struct({
  type: Schema.String,
  parameters: Schema.optional(Schema.NullOr(Schema.Unknown)),
});

const PullRequestRuleParameters = Schema.Struct({
  required_approving_review_count: Schema.Number,
  require_code_owner_review: Schema.optional(Schema.Boolean),
  required_review_thread_resolution: Schema.optional(Schema.Boolean),
  require_last_push_approval: Schema.optional(Schema.Boolean),
  allowed_merge_methods: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  required_reviewers: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});

const RequiredStatusCheck = Schema.Struct({
  context: Schema.String,
  integration_id: Schema.optional(Schema.NullOr(Schema.Number)),
});

const RequiredStatusChecksParameters = Schema.Struct({
  strict_required_status_checks_policy: Schema.optional(Schema.Boolean),
  required_status_checks: Schema.Array(RequiredStatusCheck),
});

const CompareResponse = Schema.Struct({
  behind_by: Schema.Number,
});

const CheckRun = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  app: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Number }))),
});

const CheckRunsResponse = Schema.Struct({
  total_count: Schema.Number,
  check_runs: Schema.Array(CheckRun),
});

const CommitStatusesResponse = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      state: Schema.String,
    }),
  ),
});

const decodeBranchRules = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(BranchRule)),
);
const decodePullRequestRuleParameters = Schema.decodeUnknownEffect(PullRequestRuleParameters);
const decodeRequiredStatusChecksParameters = Schema.decodeUnknownEffect(
  RequiredStatusChecksParameters,
);
const decodeCompareResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(CompareResponse));
const decodeCheckRunsResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CheckRunsResponse),
);
const decodeCommitStatusesResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CommitStatusesResponse),
);

interface StackMergeLayer {
  readonly number: number;
  readonly headSha?: string | undefined;
}

interface VerifiedRules {
  readonly strictUpToDate: boolean;
  readonly requiredChecks: ReadonlyArray<typeof RequiredStatusCheck.Type>;
}

function hasNextPage(headers: Readonly<Record<string, string | undefined>>): boolean {
  return /\brel="next"(?=[,;\s]|$)/i.test(headers.link ?? headers.Link ?? "");
}

function isUnrestrictedIntegrationId(id: number | null | undefined): boolean {
  return id == null || id === -1;
}

function isPassingCheckRun(run: typeof CheckRun.Type): boolean {
  return (
    run.status === "completed" &&
    (run.conclusion === "success" || run.conclusion === "neutral" || run.conclusion === "skipped")
  );
}

const fetchAndVerifyBranchRules = Effect.fn("stackMergeBypass.verifyBranchRules")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  base: string,
  mergeMethod: Exclude<PullRequestMergeMethod, "fast-forward">,
) {
  const rules: Array<typeof BranchRule.Type> = [];
  let finished = false;
  for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const response = yield* api.rest({
      host,
      operation: "runGitHubStackAction",
      path: `${endpoint}/rules/branches/${encodeURIComponent(base)}?${query}`,
    });
    if (response.truncated) {
      return null;
    }
    const pageRules = yield* decodeBranchRules(response.body);
    for (const rule of pageRules) {
      rules.push(rule);
    }
    if (!hasNextPage(response.headers)) {
      finished = true;
      break;
    }
  }
  if (!finished) {
    return null;
  }

  let hasUpdateRule = false;
  let strictUpToDate = false;
  const requiredChecks: Array<typeof RequiredStatusCheck.Type> = [];

  for (const rule of rules) {
    if (rule.type === "update") {
      hasUpdateRule = true;
      continue;
    }
    if (ALLOWED_STATIC_RULE_TYPES.has(rule.type)) {
      continue;
    }
    if (rule.type === "pull_request") {
      const params = yield* decodePullRequestRuleParameters(rule.parameters);
      if (
        params.required_approving_review_count !== 0 ||
        params.require_code_owner_review === true ||
        params.required_review_thread_resolution === true ||
        params.require_last_push_approval === true ||
        (params.required_reviewers?.length ?? 0) > 0 ||
        (params.allowed_merge_methods != null &&
          !params.allowed_merge_methods.includes(mergeMethod))
      ) {
        return null;
      }
      continue;
    }
    if (rule.type === "required_status_checks") {
      const params = yield* decodeRequiredStatusChecksParameters(rule.parameters);
      if (params.strict_required_status_checks_policy === true) {
        strictUpToDate = true;
      }
      for (const check of params.required_status_checks) {
        requiredChecks.push(check);
      }
      continue;
    }
    return null;
  }

  if (!hasUpdateRule) {
    return null;
  }
  const verified: VerifiedRules = { strictUpToDate, requiredChecks };
  return verified;
});

const verifyStrictUpToDate = Effect.fn("stackMergeBypass.verifyStrictUpToDate")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  base: string,
  sha: string,
) {
  const response = yield* api.rest({
    host,
    operation: "runGitHubStackAction",
    path: `${endpoint}/compare/${encodeURIComponent(base)}...${encodeURIComponent(sha)}?per_page=1`,
  });
  if (response.truncated) {
    return false;
  }
  const compared = yield* decodeCompareResponse(response.body);
  return compared.behind_by === 0;
});

const fetchAllCheckRuns = Effect.fn("stackMergeBypass.fetchAllCheckRuns")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  sha: string,
) {
  const collected: Array<typeof CheckRun.Type> = [];
  for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const response = yield* api.rest({
      host,
      operation: "runGitHubStackAction",
      path: `${endpoint}/commits/${encodeURIComponent(sha)}/check-runs?${query}`,
    });
    if (response.truncated) {
      return null;
    }
    const decoded = yield* decodeCheckRunsResponse(response.body);
    for (const run of decoded.check_runs) {
      collected.push(run);
    }
    if (!hasNextPage(response.headers)) {
      return collected.length >= decoded.total_count ? collected : null;
    }
  }
  return null;
});

const fetchAllCommitStatuses = Effect.fn("stackMergeBypass.fetchAllCommitStatuses")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  sha: string,
) {
  const collected: Array<{ readonly context: string; readonly state: string }> = [];
  for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const response = yield* api.rest({
      host,
      operation: "runGitHubStackAction",
      path: `${endpoint}/commits/${encodeURIComponent(sha)}/status?${query}`,
    });
    if (response.truncated) {
      return null;
    }
    const decoded = yield* decodeCommitStatusesResponse(response.body);
    for (const status of decoded.statuses) {
      collected.push(status);
    }
    if (!hasNextPage(response.headers)) {
      return collected;
    }
  }
  return null;
});

const verifyLayerChecks = Effect.fn("stackMergeBypass.verifyLayerChecks")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  layer: StackMergeLayer,
  requiredChecks: ReadonlyArray<typeof RequiredStatusCheck.Type>,
) {
  if (!layer.headSha) {
    return false;
  }
  if (requiredChecks.length === 0) {
    return true;
  }
  const checkRuns = yield* fetchAllCheckRuns(api, host, endpoint, layer.headSha);
  if (checkRuns === null) {
    return false;
  }
  const needsLegacyStatuses = requiredChecks.some((check) =>
    isUnrestrictedIntegrationId(check.integration_id),
  );
  const statuses = needsLegacyStatuses
    ? yield* fetchAllCommitStatuses(api, host, endpoint, layer.headSha)
    : [];
  if (statuses === null) {
    return false;
  }

  for (const required of requiredChecks) {
    const unrestricted = isUnrestrictedIntegrationId(required.integration_id);
    let newest: typeof CheckRun.Type | undefined;
    for (const run of checkRuns) {
      if (run.name !== required.context) continue;
      if (!unrestricted && run.app?.id !== required.integration_id) continue;
      if (newest === undefined || run.id > newest.id) {
        newest = run;
      }
    }
    if (unrestricted) {
      const legacy = statuses.find((status) => status.context === required.context);
      if (newest !== undefined && !isPassingCheckRun(newest)) {
        return false;
      }
      if (legacy !== undefined && legacy.state !== "success") {
        return false;
      }
      if (newest === undefined && legacy === undefined) {
        return false;
      }
      continue;
    }
    if (newest === undefined || !isPassingCheckRun(newest)) {
      return false;
    }
  }
  return true;
});

const canRetryWithBypass = Effect.fn("stackMergeBypass.canRetryWithBypass")(function* (
  api: GitHubRest.GitHubRest["Service"],
  host: string,
  endpoint: string,
  base: string,
  layers: ReadonlyArray<StackMergeLayer>,
  mergeMethod: Exclude<PullRequestMergeMethod, "fast-forward">,
) {
  const verifiedRules = yield* fetchAndVerifyBranchRules(api, host, endpoint, base, mergeMethod);
  if (verifiedRules === null) {
    return false;
  }
  if (verifiedRules.strictUpToDate) {
    for (const layer of layers) {
      if (!layer.headSha) {
        return false;
      }
      const upToDate = yield* verifyStrictUpToDate(api, host, endpoint, base, layer.headSha);
      if (!upToDate) {
        return false;
      }
    }
  }
  for (const layer of layers) {
    const ok = yield* verifyLayerChecks(api, host, endpoint, layer, verifiedRules.requiredChecks);
    if (!ok) {
      return false;
    }
  }
  return true;
});

/**
 * Retries a GitHub Native Stack `merge-async` once with `bypass_rules: true` only when the
 * initial refusal matches an update-restricted branch, no review or queue rules apply, and
 * every required status check passes on every open layer. Fails closed on any ambiguity or error.
 */
export const retryProtectedRefStackMerge = Effect.fn("retryProtectedRefStackMerge")(function* <E>(
  api: GitHubRest.GitHubRest["Service"],
  input: {
    readonly repository: string;
    readonly host: string;
    readonly number: number;
  },
  stack: {
    readonly base: string;
  },
  layers: ReadonlyArray<StackMergeLayer>,
  mergeMethod: Exclude<PullRequestMergeMethod, "fast-forward">,
  failed: StackMergeResponse,
  decode: (raw: string) => Effect.Effect<StackMergeResponse, E>,
  onInvalid: () => E,
) {
  if (failed.details.message?.trim().toLowerCase() !== PROTECTED_REF_MESSAGE) {
    return failed;
  }
  const targetSha = layers.find((layer) => layer.number === input.number)?.headSha;
  if (!targetSha) {
    return failed;
  }
  const endpoint = `repos/${input.repository}`;
  const allowed = yield* canRetryWithBypass(
    api,
    input.host,
    endpoint,
    stack.base,
    layers,
    mergeMethod,
  ).pipe(Effect.orElseSucceed(() => false));
  if (!allowed) {
    return failed;
  }

  const retryRequest = yield* api.rest({
    host: input.host,
    operation: "runGitHubStackAction",
    method: "PUT",
    path: `${endpoint}/pulls/${input.number}/merge-async`,
    body: {
      merge_method: mergeMethod,
      merge_action: "default",
      sha: targetSha,
      bypass_rules: true,
    },
  });
  let result = yield* decode(retryRequest.body);

  const deadline = (yield* Clock.currentTimeMillis) + MERGE_POLL_TIMEOUT_MS;
  for (
    let attempt = 0;
    result.status === "pending" && (yield* Clock.currentTimeMillis) < deadline;
    attempt++
  ) {
    const uuid = result.details.uuid;
    if (!uuid) {
      return yield* Effect.fail(onInvalid());
    }
    yield* Effect.sleep(Math.min(1_000 * 2 ** attempt, 10_000));
    const poll = yield* api.rest({
      host: input.host,
      operation: "runGitHubStackAction",
      path: `${endpoint}/pulls/${input.number}/merge-async/${encodeURIComponent(uuid)}`,
    });
    result = yield* decode(poll.body);
  }
  return result;
});
