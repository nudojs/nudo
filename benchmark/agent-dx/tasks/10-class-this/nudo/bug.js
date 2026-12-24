export class Builder {
  constructor(initial) {
    this.value = initial;
  }

  // Bug: withValue returns the number argument instead of the receiver (fluent this contract).
  withValue(value) {
    this.value = value;
    return value;
  }
}
