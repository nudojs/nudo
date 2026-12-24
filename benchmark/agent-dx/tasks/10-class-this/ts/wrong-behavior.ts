export class Builder {
  value: number;

  constructor(initial: number) {
    this.value = initial;
  }

  // Wrong behavior: returns a detached snapshot instead of the receiver, breaking fluent chaining.
  withValue(value: number): this {
    this.value = value;
    return { value };
  }
}
