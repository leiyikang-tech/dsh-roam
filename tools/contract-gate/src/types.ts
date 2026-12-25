export interface ServerEntry {
  url: string;
}

export interface OpenAPI {
  openapi?: string;
  info?: { title?: string; version?: string };
  servers?: ServerEntry[];
  security?: unknown[];
  paths?: Record<string, Record<string, unknown>>;
  components?: {
    securitySchemes?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
    schemas?: Record<string, unknown>;
    responses?: Record<string, unknown>;
  };
  'x-internal-contracts'?: Array<{
    contractId: string;
    operations?: Array<{ operationId: string; path: string; method?: string }>;
  }>;
  'x-stream-contracts'?: Array<{
    contractId: string;
    transport: 'SSE' | 'WS';
    path: string;
    operationId: string;
  }>;
  [key: string]: unknown;
}
