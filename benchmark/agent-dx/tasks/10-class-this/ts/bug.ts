export class Builder {
  value: number;

  constructor(initial: number) {
    this.value = initial;
  }

  // Bug: withValue returns the number argument instead of the receiver (fluent this contract).
  withValue(value: number): this {
    this.value = value;
    return value;
  }
}
