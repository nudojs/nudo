export class Builder {
  value: number;

  constructor(initial: number) {
    this.value = initial;
  }

  withValue(value: number): this {
    this.value = value;
    return this;
  }
}
