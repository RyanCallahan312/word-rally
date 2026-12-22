import { escape } from "effect/RegExp";
import type { Reporter, TestCase, TestSuite, Vitest } from "vitest/node";

const matchesLine = (
  test: TestCase | TestSuite,
  lines: readonly number[]
): boolean =>
  (test.location !== undefined && lines.includes(test.location.line)) ||
  (test.parent.type === "suite" && matchesLine(test.parent, lines));

// Vitest validates the tag expression before collection. Its public reporter
// API exposes tags but collapses filtered and explicitly skipped cases.
const matchesTags = (expression: string, tags: readonly string[]) => {
  const tokens = expression.match(/&&|\|\||[!()]|[^\s!()&|]+/gu) ?? [];
  let index = 0;

  const consume = (symbol: string, word: string) => {
    if (tokens[index] === symbol || tokens[index]?.toLowerCase() === word) {
      index += 1;

      return true;
    }

    return false;
  };

  const parse = (precedence = 0): boolean => {
    const atom = (): boolean => {
      if (consume("!", "not")) {
        return !atom();
      }

      const token = tokens[index];
      index += 1;

      if (token === "(") {
        const value = parse();
        index += 1;

        return value;
      }

      if (token === undefined || token === "") {
        throw new Error(`Invalid tag expression: ${expression}`);
      }

      const pattern = new RegExp(
        `^${token.split("*").map(escape).join(".*")}$`,
        "u"
      );

      return tags.some((tag) => pattern.test(tag));
    };

    let result = atom();

    while (consume("&&", "and")) {
      result = atom() && result;
    }

    if (precedence === 1) {
      return result;
    }

    while (consume("||", "or")) {
      result = parse(1) || result;
    }

    return result;
  };

  return parse();
};

export default class StrictReporter implements Reporter {
  private pattern: RegExp | undefined;
  private readonly lines = new Map<string, readonly number[]>();
  private tags: readonly string[] = [];
  private readonly stderr = process.stderr;

  onInit(ctx: Vitest) {
    this.pattern = ctx.getGlobalTestNamePattern();
    this.tags = ctx.config.tagsFilter ?? [];
  }

  onTestRunStart: NonNullable<Reporter["onTestRunStart"]> = (
    specifications
  ) => {
    for (const spec of specifications) {
      if (spec.testLines !== undefined && spec.testLines.length > 0) {
        this.lines.set(spec.moduleId, spec.testLines);
      }
    }
  };

  private excluded(test: TestCase) {
    const lines = this.lines.get(test.module.moduleId);

    return (
      (this.pattern !== undefined && !this.pattern.test(test.fullName)) ||
      (lines !== undefined && !matchesLine(test, lines)) ||
      this.tags.some((filter) => !matchesTags(filter, test.tags))
    );
  }

  // The JSON reporter alone would discard intercepted console output.
  onUserConsoleLog: NonNullable<Reporter["onUserConsoleLog"]> = (log) => {
    if (log.type === "stdout" && log.content.startsWith("ORACLE_SEED ")) {
      process.stdout.write(log.content);
    } else {
      this.stderr.write(log.content);
    }
  };

  onTestRunEnd: NonNullable<Reporter["onTestRunEnd"]> = (
    modules,
    errors,
    reason
  ) => {
    let numPassedTests = 0;
    let numTotalTests = 0;

    for (const error of errors) {
      console.error(error.stack ?? error.message);
    }

    for (const file of modules) {
      for (const suite of [file, ...file.children.allSuites()]) {
        for (const error of suite.errors()) {
          console.error(file.relativeModuleId, error.stack ?? error.message);
        }
      }

      for (const test of file.children.allTests()) {
        const result = test.result();

        if (result.state === "skipped" && this.excluded(test)) {
          continue;
        }

        numTotalTests += 1;

        if (result.state === "passed") {
          numPassedTests += 1;
        } else {
          console.error(file.relativeModuleId, test.fullName, result.state);

          for (const error of result.errors ?? []) {
            console.error(error.stack ?? error.message);
          }
        }
      }
    }

    console.log(
      JSON.stringify({
        reporter: "StrictReporter",
        success: reason === "passed",
        numPassedTests,
        numTotalTests,
      })
    );
  };
}
