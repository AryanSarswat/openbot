import { Schema } from "effect";
import { causeHelpers } from "../effect-boundary";

export class RunnerFailure extends Schema.TaggedError<RunnerFailure>()("RunnerFailure", {
  cause: Schema.Defect(),
}) {}

export const { io: runnerIO, sync: runnerSync, rewrap: toRunnerFailure } = causeHelpers(RunnerFailure);

export function runnerFailed(message: string): RunnerFailure {
  return new RunnerFailure({ cause: new Error(message) });
}

export class RunnerRefused extends Error {}

export class RunnerClosed extends RunnerRefused {}

export class RunnerProcessGone extends RunnerRefused {}

export class RunnerOff extends Error {}
