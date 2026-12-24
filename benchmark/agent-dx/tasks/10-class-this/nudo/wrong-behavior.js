export class Builder {
  constructor(initial) {
    this.value = initial;
  }

  // Wrong behavior: returns a detached snapshot instead of the receiver, breaking fluent chaining.
  withValue(value) {
    this.value = value;
    return { value };
  }
}
