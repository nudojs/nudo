export class Builder {
  constructor(initial) {
    this.value = initial;
    this.touched = false;
  }

  withValue(value) {
    this.value = value;
    this.touched = true;
    return this;
  }
}
