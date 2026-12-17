/**
 * The oracle a command asks when it is told `--live`: one pinned model, through the key the
 * environment holds. Commands never read a key from a flag or a file, and a dry run builds no
 * oracle at all, so nothing is sent unless `--live` is typed.
 *
 * The model id says which door it goes through. An id with an owner (`typesafe/jev-1.13`,
 * `anthropic/claude-haiku-5-5`) is an OpenRouter id and needs `OPENROUTER_API_KEY`; a bare Jev id
 * (`jev-1.13.0`) goes to TypeSafe with `TYPESAFE_API_KEY`. Jev answers through its own wire
 * format; any other family answers through the JSON adapter.
 */

import { modelFamily } from "../ledger/calibration.ts";
import { LlmJsonOracle } from "../oracles/llm-json.ts";
import { jev, jevViaOpenRouter } from "../oracles/systemone.ts";
import type { Oracle } from "../types.ts";
import { CliError } from "./args.ts";

/** The environment a live oracle reads: `TYPESAFE_API_KEY` and `OPENROUTER_API_KEY`, no others. */
export type OracleEnv = Readonly<Record<string, string | undefined>>;

/**
 * Build the live oracle for `model`. No retries: a spend cap counts requests, and a retried
 * request the first attempt already paid for would be bought twice. Throws a usage error that
 * names the missing key or the malformed id.
 */
export function liveOracle(
  model: string | undefined,
  command: string,
  env: OracleEnv = process.env,
): Oracle {
  if (model === undefined || model.trim() === "") {
    throw new CliError(
      '--live needs a model: set "model" in the gate file, or pass --model',
      command,
    );
  }
  const owned = model.includes("/");
  const isJev = modelFamily(model) === "jev";
  if (!owned) {
    if (!isJev) {
      throw new CliError(
        `--live: "${model}" has no owner; use an OpenRouter id such as anthropic/claude-haiku-5-5, or a bare Jev id for TypeSafe`,
        command,
      );
    }
    if (!env.TYPESAFE_API_KEY) {
      throw new CliError(
        `--live: ${model} is asked of TypeSafe and needs TYPESAFE_API_KEY in the environment`,
        command,
      );
    }
    return jev({ model, apiKey: env.TYPESAFE_API_KEY, maxRetries: 0 });
  }
  if (!env.OPENROUTER_API_KEY) {
    throw new CliError(
      `--live: ${model} is asked through OpenRouter and needs OPENROUTER_API_KEY in the environment`,
      command,
    );
  }
  return isJev
    ? jevViaOpenRouter({ model, apiKey: env.OPENROUTER_API_KEY, maxRetries: 0 })
    : new LlmJsonOracle({ model, apiKey: env.OPENROUTER_API_KEY });
}
