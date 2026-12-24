export class Builder {
  value: number;
  touched: boolean;

  constructor(initial: number) {
    this.value = initial;
    this.touched = false;
  }

  withValue(value: number): this {
    this.value = value;
    this.touched = true;
    return this;
  }
}
