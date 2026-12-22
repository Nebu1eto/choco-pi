import type { FigmaValue } from "../src/figma-values.ts";

export class ApiError extends Error {
  public readonly status?: number;
  public readonly details?: FigmaValue;
  public readonly service?: string;
  public readonly code?: string;

  constructor(
    message: string,
    status?: number,
    details?: FigmaValue,
    service?: string,
    code?: string,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
    this.service = service;
    this.code = code;
  }
}
