export class Builder {
  constructor(initial) {
    this.value = initial;
  }

  withValue(value) {
    this.value = value;
    return this;
  }
}
