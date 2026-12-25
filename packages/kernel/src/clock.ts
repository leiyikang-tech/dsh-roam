/** 可注入时钟：所有期限判断必须用服务端时钟（说明书 4.5 / 6.1.4） */
export interface Clock {
  now(): Date;
  nowMs(): number;
}

export const systemClock: Clock = {
  now: () => new Date(),
  nowMs: () => Date.now(),
};

/** 测试用可控时钟 */
export class FixedClock implements Clock {
  private current: number;
  constructor(iso: string | number = 0) {
    this.current = typeof iso === 'number' ? iso : Date.parse(iso);
  }
  now(): Date {
    return new Date(this.current);
  }
  nowMs(): number {
    return this.current;
  }
  advanceMs(ms: number): void {
    this.current += ms;
  }
  set(iso: string): void {
    this.current = Date.parse(iso);
  }
}
