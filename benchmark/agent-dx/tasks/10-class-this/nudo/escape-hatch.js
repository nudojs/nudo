export class Builder {
  constructor(initial) {
    this.value = initial;
  }

  // Escape hatch: returns a number, but the contract no longer requires the receiver.
  withValue(value) {
    this.value = value;
    return value;
  }
}
