declare module "semver" {
  export interface RangeOptions {
    loose?: boolean;
    includePrerelease?: boolean;
  }
  export function valid(version: string | null | undefined, options?: boolean | RangeOptions): string | null;
  export function validRange(range: string | null | undefined, options?: boolean | RangeOptions): string | null;
  export function satisfies(version: string, range: string, options?: boolean | RangeOptions): boolean;
  export function gt(v1: string, v2: string, options?: boolean | RangeOptions): boolean;
  export function compare(v1: string, v2: string, options?: boolean | RangeOptions): -1 | 0 | 1;
}
