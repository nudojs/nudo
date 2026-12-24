export class Builder {
  value: number;

  constructor(initial: number) {
    this.value = initial;
  }

  // Escape hatch: returns a number, but the return type is widened to any.
  withValue(value: number): any {
    this.value = value;
    return value;
  }
}
