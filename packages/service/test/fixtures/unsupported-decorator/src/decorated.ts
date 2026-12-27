function dec(target: unknown): void {
  void target;
}

@dec
export class Decorated {
  value: number = 1;
}
