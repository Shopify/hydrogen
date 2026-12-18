export class AbortSuiteError extends Error {
  constructor(reason: string) {
    super(`Aborting suite: ${reason}`);
    this.name = "AbortSuiteError";
  }
}

export class SkipTestGroupError extends Error {
  constructor(reason: string) {
    super(`Skipping test group: ${reason}`);
    this.name = "SkipTestGroupError";
  }
}
