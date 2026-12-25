// Minimal ambient type declarations for Bun test helpers and runtime APIs
// referenced during Next.js / TypeScript typechecking without adding @types/bun.

declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;

  export interface ExpectMatchers<T = unknown> {
    toBe(expected: T): void;
    toEqual(expected: unknown): void;
    toMatchObject(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toMatch(expected: string | RegExp): void;
    toThrow(expected?: string | RegExp | Error): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toHaveLength(length: number): void;
    toBeGreaterThan(n: number): void;
    toBeGreaterThanOrEqual(n: number): void;
    toBeLessThan(n: number): void;
    toBeLessThanOrEqual(n: number): void;
    not: ExpectMatchers<T>;
  }

  export function expect<T = unknown>(actual: T): ExpectMatchers<T>;
}

interface ImportMeta {
  main?: boolean;
  dir?: string;
  path?: string;
  file?: string;
}

declare namespace Bun {
  namespace YAML {
    function parse(input: string): unknown;
  }
}
